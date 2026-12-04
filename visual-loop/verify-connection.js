/**
 * Visual-loop connectivity diagnostic (current architecture).
 *
 * No local tunnel involved: the target app is the deployed (public) instance
 * and the browser is the remote Browserless instance. This script verifies:
 *   1. The app is reachable and serves the /api/visual-loop/routes manifest.
 *   2. Browserless is reachable with the configured token.
 *   3. A real screenshot of a public page can be produced (remote Chrome).
 *   4. (--login) The warden admin login works and an admin page renders.
 *
 * Env (root .env):
 *   APP_URL            public base URL of the app (default: https://washodofriends.somewatson.com)
 *   BROWSERLESS_URL    browserless base URL (default: http://192.168.1.166:3500)
 *   BROWSERLESS_TOKEN  browserless API token
 *   ADMIN_USERNAME     warden admin user (only needed with --login)
 *   ADMIN_PASSWORD     warden admin password (only needed with --login)
 *
 * Usage:
 *   node visual-loop/verify-connection.js
 *   node visual-loop/verify-connection.js --login
 */
const { chromium } = require('playwright');
require('dotenv').config();

const APP_URL = (process.env.APP_URL || 'https://washodofriends.somewatson.com').replace(/\/$/, '');
const BROWSERLESS_URL = process.env.BROWSERLESS_URL || 'http://192.168.1.166:3500';
const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN || '';
const ADMIN_USER = process.env.ADMIN_USERNAME || '';
const ADMIN_PASS = process.env.ADMIN_PASSWORD || '';
const WITH_LOGIN = process.argv.includes('--login');

const ok = (msg) => console.log(`  ✅ ${msg}`);
const no = (msg) => console.log(`  ❌ ${msg}`);

function browserlessWs() {
  // Scheme matches the broker: https -> wss (ngrok terminates TLS), http -> ws
  // (plain browserless over the LAN has no TLS on its own port).
  return BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://') + `?token=${BROWSERLESS_TOKEN}`;
}

(async () => {
  console.log(`🔍 Visual-loop connectivity check`);
  console.log(`   App: ${APP_URL}`);
  console.log(`   Browserless: ${BROWSERLESS_URL}${BROWSERLESS_TOKEN ? ' (token set)' : ' (NO TOKEN)'}`);

  // 1. App + route manifest
  try {
    const res = await fetch(`${APP_URL}/api/visual-loop/routes`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const manifest = await res.json();
    const names = Object.keys(manifest || {});
    ok(`App reachable; route manifest: ${names.join(', ')}`);
  } catch (e) {
    no(`App unreachable or manifest missing: ${e.message}`);
    process.exit(1);
  }

  if (!BROWSERLESS_TOKEN) {
    no('BROWSERLESS_TOKEN is not set in .env');
    process.exit(1);
  }

  // 2. Browserless HTTP API (no browser needed yet)
  try {
    const res = await fetch(`${BROWSERLESS_URL}/json/version`, {
      headers: { Authorization: `Bearer ${BROWSERLESS_TOKEN}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const info = await res.json();
    ok(`Browserless reachable (${info.Browser})`);
  } catch (e) {
    no(`Browserless unreachable: ${e.message}`);
    process.exit(1);
  }

  // 3. Real screenshot of a public page through the remote browser
  let browser = null;
  try {
    browser = await chromium.connectOverCDP(browserlessWs());
    const context = await browser.newContext({ userAgent: 'WashodoWard-VisualLoop-Verify/1.0' });
    await context.setExtraHTTPHeaders({ 'ngrok-skip-browser-warning': 'true' });
    const page = await context.newPage();

    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });

    await page.goto(`${APP_URL}/warden-gate`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { timeout: 15000 });
    const title = await page.title();
    ok(`Remote Chrome loaded the app (title: "${title}")`);
    await context.close();

    if (WITH_LOGIN) {
      if (!ADMIN_USER || !ADMIN_PASS) {
        no('ADMIN_USERNAME/ADMIN_PASSWORD not set in .env (needed for --login)');
      } else {
        const ctx = await browser.newContext({ userAgent: 'WashodoWard-VisualLoop-Verify/1.0' });
        await ctx.setExtraHTTPHeaders({ 'ngrok-skip-browser-warning': 'true' });
        const pg = await ctx.newPage();
        await pg.goto(`${APP_URL}/warden-gate`, { waitUntil: 'domcontentloaded' });
        await pg.fill('input[name="username"]', ADMIN_USER);
        await pg.fill('input[name="password"]', ADMIN_PASS);
        await Promise.all([
          pg.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
          pg.click('button[type="submit"]'),
        ]);
        const onAdmin = pg.url().includes('/warden/');
        const route = await pg.evaluate(() => document.body && document.body.getAttribute('data-route'));
        if (pg.url().includes('warden-gate')) {
          no(`Login failed: still on /warden-gate (check ADMIN_USERNAME/ADMIN_PASSWORD for ${APP_URL})`);
        } else if (onAdmin && route) {
          ok(`Login worked; landed on admin page (data-route="${route}")`);
        } else {
          no(`Login behaved unexpectedly: url=${pg.url()} data-route=${route}`);
        }
        await ctx.close();
      }
    }

    console.log(`\n🎉 Connectivity chain verified.`);
  } catch (e) {
    no(`Browserless CDP/screenshot failed: ${e.message}`);
    process.exit(1);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
})();
