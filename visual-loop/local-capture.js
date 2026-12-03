/**
 * Visual-loop orchestrator (current architecture).
 *
 * No local tunnel needed: the target app is the deployed (public) instance and
 * the browser is the remote Browserless instance. The script:
 *   1. Discovers admin pages from GET /api/visual-loop/routes.
 *   2. Connects to Browserless over CDP.
 *   3. Logs into the warden admin once per viewport context.
 *   4. For every route x viewport: navigates, waits for body[data-loaded="true"],
 *      verifies body[data-route] matches the expected route (handshake), and
 *      saves a full-page PNG, a viewport PNG and the rendered HTML.
 *
 * Storage: visual-loop/screenshots/audit-<ts>/<route>/<viewport>/* plus a
 * `latest/` mirror of the last successful run.
 *
 * Env (root .env):
 *   APP_URL            public base URL (default: https://washodofriends.somewatson.com)
 *   BROWSERLESS_URL    browserless base URL (default: http://192.168.1.166:3500)
 *   BROWSERLESS_TOKEN  browserless API token (required)
 *   ADMIN_USERNAME     warden admin username (required for warden routes)
 *   ADMIN_PASSWORD     warden admin password
 *   TEST_USERNAME      a tracked streamer used for the public profile capture
 *
 * Usage:
 *   node visual-loop/local-capture.js                 # full audit
 *   node visual-loop/local-capture.js streamers       # single route (name from manifest)
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const APP_URL = (process.env.APP_URL || 'https://washodofriends.somewatson.com').replace(/\/$/, '');
const BROWSERLESS_URL = process.env.BROWSERLESS_URL || 'http://192.168.1.166:3500';
const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN || '';
const ADMIN_USER = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASSWORD || 'password';
const TEST_USERNAME = process.env.TEST_USERNAME || 'washodo';

const VIEWPORTS = [
  { name: 'desktop', width: 1920, height: 1080 },
  { name: 'productivity', width: 1280, height: 1440 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 375, height: 667 },
];

// Public (non-warden) pages, captured without auth.
const CORE_ROUTES = [
  { name: 'home', path: '/', dataRoute: 'status' },
  { name: 'public-profile', path: `/streamer/${TEST_USERNAME}`, dataRoute: 'streamer-detail' },
];

const SCREENSHOT_ROOT = path.join(__dirname, 'screenshots');

function browserlessWs() {
  // Scheme matches the broker: https -> wss (ngrok terminates TLS), http -> ws
  // (plain browserless over the LAN has no TLS on its own port).
  return BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://') + `?token=${BROWSERLESS_TOKEN}`;
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function discoverWardenRoutes() {
  const res = await fetch(`${APP_URL}/api/visual-loop/routes`);
  if (!res.ok) throw new Error(`Route manifest returned HTTP ${res.status}`);
  const manifest = await res.json();
  // 'warden-dashboard' is a redirect alias for /warden/streamers; skip it to
  // avoid a duplicate capture (its data-route would be warden-streamers).
  return Object.entries(manifest || {})
    .filter(([name]) => name !== 'warden-dashboard')
    .map(([name, routePath]) => ({
      name,
      path: String(routePath),
      dataRoute: name,
      requireAuth: true,
    }));
}

async function login(page) {
  await page.goto(`${APP_URL}/warden-gate`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="username"]', ADMIN_USER);
  await page.fill('input[name="password"]', ADMIN_PASS);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);
  if (page.url().includes('warden-gate')) {
    throw new Error(`Login failed for ${APP_URL} (check ADMIN_USERNAME/ADMIN_PASSWORD in .env)`);
  }
}

// Wait for the server-rendered page to be ready, then verify the route handshake.
async function ensureLoaded(page, expectedDataRoute) {
  await page.waitForSelector('body[data-loaded="true"]', { timeout: 20000 });
  await sleep(400); // let images/fonts settle
  const actual = await page.evaluate(() => document.body.getAttribute('data-route'));
  if (expectedDataRoute && actual !== expectedDataRoute) {
    throw new Error(`Route handshake mismatch: expected data-route="${expectedDataRoute}", got "${actual}"`);
  }
}

async function applyViewport(page, vp) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 1,
    mobile: vp.name === 'mobile',
  });
}

function saveArtifacts(baseDir, routeName, vpName, page) {
  const dir = path.join(baseDir, routeName, vpName);
  fs.mkdirSync(dir, { recursive: true });

  const base = `${routeName}-${vpName}`;
  const fullPage = path.join(dir, `${base}.png`);
  const viewportShot = path.join(dir, `${base}-viewport.png`);
  const html = path.join(dir, `${base}.html`);

  return Promise.all([
    page.screenshot({ path: fullPage, fullPage: true }),
    page.screenshot({ path: viewportShot, fullPage: false }),
    page.content().then((c) => fs.writeFileSync(html, c)),
  ]).then(() => ({ fullPage, viewportShot, html }));
}

function mirrorLatest(dir, routeName, vpName) {
  const src = path.join(dir, routeName, vpName);
  const latest = path.join(SCREENSHOT_ROOT, 'latest', routeName, vpName);
  fs.mkdirSync(latest, { recursive: true });
  for (const f of fs.readdirSync(src)) {
    fs.copyFileSync(path.join(src, f), path.join(latest, f));
  }
}

(async () => {
  if (!BROWSERLESS_TOKEN) {
    console.error('❌ BROWSERLESS_TOKEN is not set in .env');
    process.exit(1);
  }

  const wardenRoutes = await discoverWardenRoutes();
  let routes = [...CORE_ROUTES, ...wardenRoutes];

  const targetArg = process.argv[2];
  if (targetArg) {
    routes = routes.filter((r) => r.name === targetArg);
    if (routes.length === 0) {
      console.error(`❌ Unknown route "${targetArg}". Options: ${['home', 'public-profile', ...wardenRoutes.map((r) => r.name)].join(', ')}`);
      process.exit(1);
    }
    console.log(`🎯 Targeted audit: ${targetArg}`);
  }

  console.log(`🚀 Visual audit -> ${APP_URL}`);
  console.log(`   Routes: ${routes.map((r) => r.name).join(', ')}`);

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const baseDir = path.join(SCREENSHOT_ROOT, `audit-${ts}`);

  // Rolling retention: keep the newest MAX_SESSIONS audit sessions and prune the
  // rest, so screenshots never pile up unbounded on disk. MAX_SESSIONS is
  // configurable via env (default 12).
  const MAX_SESSIONS = parseInt(process.env.MAX_SESSIONS || '12', 10);
  (function pruneSessions() {
    if (!fs.existsSync(SCREENSHOT_ROOT)) return;
    const sessions = fs.readdirSync(SCREENSHOT_ROOT)
      .filter((d) => /^audit-/.test(d))
      .sort()
      .reverse(); // newest first (timestamps sort lexically = chronologically)
    for (const old of sessions.slice(MAX_SESSIONS)) {
      fs.rmSync(path.join(SCREENSHOT_ROOT, old), { recursive: true, force: true });
      console.log(`   🧹 Pruned old session: ${old}`);
    }
  })();

  let browser = null;
  let failed = 0;
  let captured = 0;

  const connect = () => chromium.connectOverCDP(browserlessWs());

  for (const vp of VIEWPORTS) {
    console.log(`\n📐 Viewport: ${vp.name} (${vp.width}x${vp.height})`);
    let context = null;
    try {
      if (!browser) browser = await connect();
      context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        userAgent: 'WashodoWard-VisualLoop-Bot/1.0',
      });
      await context.setExtraHTTPHeaders({
        'Cache-Control': 'no-cache',
        // Lets the browser through ngrok's interstitial so captures hit the app
        // (also avoids loading ngrok's interstitial assets - saves bandwidth).
        'ngrok-skip-browser-warning': 'true',
      });
      let page = await context.newPage();
      await applyViewport(page, vp);

      const hasWarden = routes.some((r) => r.requireAuth);
      if (hasWarden) await login(page);

      for (const route of routes) {
        let attempts = 0;
        const maxAttempts = 3;
        for (;;) {
          attempts += 1;
          try {
            await page.goto(`${APP_URL}${route.path}`, { waitUntil: 'domcontentloaded' });
            await ensureLoaded(page, route.dataRoute);
            const saved = await saveArtifacts(baseDir, route.name, vp.name, page);
            mirrorLatest(baseDir, route.name, vp.name);
            captured += 1;
            console.log(`   ✅ ${route.name} [${vp.name}] (${saved.fullPage.split('/').slice(-3).join('/')})`);
            break;
          } catch (err) {
            const msg = String(err && err.message || err);
            console.error(`   ❌ ${route.name} [${vp.name}] attempt ${attempts}/${maxAttempts}: ${msg.slice(0, 200)}`);
            if (msg.includes('closed') || msg.includes('Target')) {
              console.log('   ♻️ Browser session lost — reconnecting...');
              try { if (browser) await browser.close().catch(() => { /* already gone */ }); } catch {}
              browser = null;
              context = null;
              try {
                browser = await connect();
                context = await browser.newContext({
                  viewport: { width: vp.width, height: vp.height },
                  userAgent: 'WashodoWard-VisualLoop-Bot/1.0',
                });
                const newPage = await context.newPage();
                await context.setExtraHTTPHeaders({
                  'Cache-Control': 'no-cache',
                  'ngrok-skip-browser-warning': 'true',
                });
                await applyViewport(newPage, vp);
                if (route.requireAuth) await login(newPage);
                page = newPage;
              } catch (re) {
                console.error(`   ♻️ Reconnect failed: ${re.message}`);
                break;
              }
            }
            if (attempts >= maxAttempts) {
              failed += 1;
              break;
            }
            await sleep(1500);
          }
        }
      }
    } catch (err) {
      failed += 1;
      console.error(`   ❌ Viewport ${vp.name} failed: ${(err && err.message) || err}`);
    } finally {
      if (context) await context.close().catch(() => {});
    }
  }

  if (browser) await browser.close().catch(() => {});
  console.log(`\n🏁 Done. ${captured} captures saved to visual-loop/screenshots/audit-${ts}/ (${failed} failed).`);
})().catch((err) => {
  console.error(`❌ Fatal: ${err.message}`);
  process.exit(1);
});
