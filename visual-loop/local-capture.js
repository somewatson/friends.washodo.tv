/**
 * Visual-loop orchestrator (current architecture).
 *
 * Browserless (remote Chrome) -> the deployed/published app (via APP_URL;
 * commonly the ngrok tunnel to the local dev instance). No local tunnel.
 *
 * Perf notes (kept on purpose):
 * - ONE browser session + ONE warden login per audit, with a page per viewport
 *   sharing the same authenticated context (CDP metrics override per page).
 * - Viewports are captured in PARALLEL for each route.
 * - ensureLoaded() polls body[data-loaded="true"] on a SHORT interval and
 *   fails fast (~6s), including a page-state reason (title/URL/text) so a bad
 *   render is diagnosed instead of waiting 20s and killing the browserless
 *   session (which causes the 'Target page closed' reconnect churn).
 * - Rolling retention: newest MAX_SESSIONS audit sessions are kept (default 12).
 *
 * Env (root .env): APP_URL, BROWSERLESS_URL, BROWSERLESS_TOKEN, ADMIN_USERNAME,
 * ADMIN_PASSWORD, TEST_USERNAME, MAX_SESSIONS (optional).
 *
 * Usage:
 *   node visual-loop/local-capture.js                 # full audit
 *   node visual-loop/local-capture.js warden-streamers  # single route (manifest name)
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const png = require('./resize-png');
require('dotenv').config();

const APP_URL = (process.env.APP_URL || 'https://washodofriends.somewatson.com').replace(/\/$/, '');
const BROWSERLESS_URL = process.env.BROWSERLESS_URL || 'http://192.168.1.166:3500';
const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN || '';
const ADMIN_USER = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASSWORD || 'password';
const TEST_USERNAME = process.env.TEST_USERNAME || 'washodo';
const MAX_SESSIONS = parseInt(process.env.MAX_SESSIONS || '12', 10);
const LOAD_TIMEOUT_MS = 6000;
const MAX_ATTEMPTS = 3;

const VIEWPORTS = [
  { name: 'desktop', width: 1920, height: 1080 },
  { name: 'productivity', width: 1280, height: 1440 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 375, height: 667 },
];

const CORE_ROUTES = [
  { name: 'home', path: '/', dataRoute: 'status' },
  { name: 'feed', path: '/feed', dataRoute: 'feed' },
  { name: 'chat', path: '/chat', dataRoute: 'chat' },
  { name: 'about', path: '/about', dataRoute: 'about' },
  { name: 'privacy', path: '/privacy', dataRoute: 'privacy' },
  { name: 'terms', path: '/terms', dataRoute: 'terms' },
  { name: 'pricing', path: '/pricing', dataRoute: 'pricing' },
  { name: 'digest', path: '/digest', dataRoute: 'digest' },
  { name: 'clips', path: '/clips', dataRoute: 'clips' },
  { name: 'account', path: '/account', dataRoute: 'account' },
  // Auth/standalone pages render without the data-loaded/data-route handshake
  // (bodyAttrs is empty): wait for the auth card instead.
  { name: 'auth-login', path: '/login', dataRoute: null, noHandshake: true, waitSel: '.auth-card' },
  { name: 'auth-signup', path: '/signup', dataRoute: null, noHandshake: true, waitSel: '.auth-card' },
  { name: 'auth-reset', path: '/reset-password', dataRoute: null, noHandshake: true, waitSel: '.auth-card' },
  { name: 'auth-verify-email', path: '/verify-email', dataRoute: null, noHandshake: true, waitSel: '.auth-card' },
];

// Discover all publicly-tracked streamer profiles (members + friends + 247s)
// so the audit covers every /streamer/:username page, not just TEST_USERNAME.
// Falls back to TEST_USERNAME when the endpoint is unreachable.
async function discoverPublicProfiles() {
  const res = await fetch(`${APP_URL}/api/streamers`).catch(() => null);
  if (!res || !res.ok) {
    console.log('   ⚠️ /api/streamers unavailable - falling back to TEST_USERNAME only');
    return [{ name: `public-profile-${TEST_USERNAME}`, path: `/streamer/${TEST_USERNAME}`, dataRoute: 'streamer-detail' }];
  }
  const data = await res.json().catch(() => ({}));
  const names = new Set();
  for (const group of ['members', 'friends', 'alwaysOn']) {
    for (const e of data[group] || []) {
      const u = (e && (e.username || e.name) || '').toString().trim();
      if (u) names.add(u);
    }
  }
  if (!names.size) {
    console.log('   ⚠️ no streamers from /api/streamers - falling back to TEST_USERNAME only');
    return [{ name: `public-profile-${TEST_USERNAME}`, path: `/streamer/${TEST_USERNAME}`, dataRoute: 'streamer-detail' }];
  }
  return [...names].sort().map((u) => ({ name: `public-profile-${u}`, path: `/streamer/${u}`, dataRoute: 'streamer-detail' }));
}

const SCREENSHOT_ROOT = path.join(__dirname, 'screenshots');
// Vision copy width cap for full-page PNGs (see resize-png.js header).
const VISION_MAX_WIDTH = 1024;

function browserlessWs() {
  // https -> wss (ngrok terminates TLS), http -> ws (LAN has no TLS of its own).
  return BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://') + `?token=${BROWSERLESS_TOKEN}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function discoverWardenRoutes() {
  const res = await fetch(`${APP_URL}/api/visual-loop/routes`);
  if (!res.ok) throw new Error(`Route manifest returned HTTP ${res.status}`);
  const manifest = await res.json();
  return Object.entries(manifest || {})
    .filter(([name]) => name !== 'warden-dashboard') // redirect alias for /warden/streamers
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

// Fast, diagnostic load check: poll for body[data-loaded="true"] on a short
// interval; on timeout, report the actual page state instead of a bare timeout.
async function ensureLoaded(page, expectedDataRoute) {
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  for (;;) {
    const ready = await page.evaluate(() => Boolean(document.body && document.body.getAttribute('data-loaded') === 'true')).catch(() => false);
    if (ready) break;
    if (Date.now() > deadline) {
      const state = await page.evaluate(() => ({
        title: document.title,
        url: location.pathname,
        text: (document.body && document.body.innerText || '').slice(0, 90).replace(/\s+/g, ' '),
      })).catch(() => ({ title: '?', url: '?', text: 'page unavailable' }));
      throw new Error(`not loaded (${LOAD_TIMEOUT_MS}ms); url=${state.url}, title=${state.title}, text="${state.text}"`);
    }
    await sleep(300);
  }
  const actual = await page.evaluate(() => document.body.getAttribute('data-route'));
  if (expectedDataRoute && actual !== expectedDataRoute) {
    throw new Error(`Route handshake mismatch: expected data-route="${expectedDataRoute}", got "${actual}"`);
  }
}

async function applyViewport(page, vp) {
  // Both halves are required on a CDP-connected browser (browserless):
  // 1) setViewportSize sizes Playwright's screenshots (viewport + fullPage).
  // 2) Emulation.setDeviceMetricsOverride makes the CSS layout viewport really
  //    narrow, so the <=768/<=640px media queries apply. With setViewportSize
  //    alone the page keeps laying out at the window width (~800), so 'mobile'
  //    captures were the DESKTOP layout squeezed into 375px; with CDP alone the
  //    layout was right but screenshots stayed at the context viewport size.
  await page.setViewportSize({ width: vp.width, height: vp.height });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 1,
    mobile: vp.width <= 768,
  });
}

async function saveArtifacts(baseDir, routeName, vpName, page) {
  const dir = path.join(baseDir, routeName, vpName);
  fs.mkdirSync(dir, { recursive: true });
  const base = `${routeName}-${vpName}`;
  await Promise.all([
    page.screenshot({ path: path.join(dir, `${base}.png`), fullPage: true }),
    page.screenshot({ path: path.join(dir, `${base}-viewport.png`), fullPage: false }),
    page.content().then((c) => fs.writeFileSync(path.join(dir, `${base}.html`), c)),
  ]);
  // Vision copy: full-page shots wider than the vision-friendly cap get a
  // downscaled copy (-1024.png) so the vision subagent can read the whole page
  // without blowing its image-token budget (server IMAGE_MAX_TOKENS=4096).
  // The original PNG stays as the archive copy for human review.
  const fullPath = path.join(dir, `${base}.png`);
  try {
    const { width: fullW } = png.pngSizeSync(fullPath);
    if (fullW > VISION_MAX_WIDTH) {
      png.resizePngSync(fullPath, path.join(dir, `${base}-1024.png`), VISION_MAX_WIDTH, 0);
    }
  } catch (err) {
    console.log(`   ⚠️ vision copy skipped for ${base}: ${String(err.message || err).slice(0, 120)}`);
  }
  return path.join(dir, `${base}.png`);
}

function mirrorLatest(dir, routeName, vpName) {
  const src = path.join(dir, routeName, vpName);
  const latest = path.join(SCREENSHOT_ROOT, 'latest', routeName, vpName);
  fs.mkdirSync(latest, { recursive: true });
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(latest, f));
}

function pruneSessions() {
  if (!fs.existsSync(SCREENSHOT_ROOT)) return;
  const sessions = fs.readdirSync(SCREENSHOT_ROOT)
    .filter((d) => /^audit-/.test(d))
    .sort()
    .reverse();
  for (const old of sessions.slice(MAX_SESSIONS)) {
    fs.rmSync(path.join(SCREENSHOT_ROOT, old), { recursive: true, force: true });
    console.log(`   🧹 Pruned old session: ${old}`);
  }
}

(async () => {
  if (!BROWSERLESS_TOKEN) {
    console.error('❌ BROWSERLESS_TOKEN is not set in .env');
    process.exit(1);
  }

  const [wardenRoutes, profileRoutes] = await Promise.all([discoverWardenRoutes(), discoverPublicProfiles()]);
  // Admin per-streamer detail (/warden/streamers/:username) is a dynamic route
  // the manifest can't express - add it using a real tracked streamer so the
  // audit covers it too.
  wardenRoutes.push({
    name: 'warden-streamer-detail',
    path: `/warden/streamers/${TEST_USERNAME}`,
    dataRoute: 'warden-streamer-detail',
    requireAuth: true,
  });
  let routes = [...CORE_ROUTES, ...profileRoutes, ...wardenRoutes];

  const targetArg = process.argv[2];
  if (targetArg) {
    const allNames = routes.map((r) => r.name);
    const wanted = new Set(targetArg.split(',').map((s) => s.trim()).filter(Boolean));
    routes = routes.filter((r) => wanted.has(r.name));
    if (!routes.length) {
      console.error(`❌ Unknown route(s) "${targetArg}". Options: ${allNames.join(', ')}`);
      process.exit(1);
    }
    console.log(`🎯 Targeted audit: ${routes.map((r) => r.name).join(', ')}`);
  }
  console.log(`🚀 Visual audit -> ${APP_URL}`);
  console.log(`   Routes: ${routes.map((r) => r.name).join(', ')} · viewports: ${VIEWPORTS.map((v) => v.name).join('+')} (parallel)`);

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const baseDir = path.join(SCREENSHOT_ROOT, `audit-${ts}`);
  pruneSessions();

  // ---- session management: one browser, one authenticated context, page per viewport ----
  let browser = null;
  let context = null;
  const pages = new Map(); // vp.name -> page

  async function buildSession() {
    if (browser) await browser.close().catch(() => {});
    browser = await chromium.connectOverCDP(browserlessWs());
    context = await browser.newContext({ userAgent: 'WashodoWard-VisualLoop-Bot/1.0' });
    await context.setExtraHTTPHeaders({
      'Cache-Control': 'no-cache',
      'ngrok-skip-browser-warning': 'true',
    });
    const hasWarden = routes.some((r) => r.requireAuth);
    if (hasWarden) {
      const p = await context.newPage();
      await login(p);
      await p.close();
    }
    pages.clear();
    await Promise.all(VIEWPORTS.map(async (vp) => {
      const page = await context.newPage();
      await applyViewport(page, vp);
      pages.set(vp.name, page);
    }));
  }

  let failed = 0;
  let captured = 0;

  async function captureAttempt(route, vp) {
    const page = pages.get(vp.name);
    await page.goto(`${APP_URL}${route.path}`, { waitUntil: 'domcontentloaded' });
    if (route.noHandshake) {
      // Auth/standalone pages render no data-loaded/data-route handshake.
      await page.waitForSelector(route.waitSel || 'form', { timeout: 8000 })
        .catch(() => page.waitForTimeout(800));
    } else {
      await ensureLoaded(page, route.dataRoute);
    }
    const file = await saveArtifacts(baseDir, route.name, vp.name, page);
    mirrorLatest(baseDir, route.name, vp.name);
    captured += 1;
    console.log(`   ✅ ${route.name} [${vp.name}] (${file.split('/').slice(-3).join('/')})`);
  }

  const isSessionGone = (err) => /closed|Target|connection/i.test(String((err && err.message) || err));

  console.log('   🔌 Connecting to browserless and logging in...');
  await buildSession();

  // A route rendered across all viewports, with per-(route,vp) retries and a
  // single session rebuild on connection loss.
  for (const route of routes) {
    const vps = VIEWPORTS.map((vp) => ({ vp, failedReasons: [] }));
    let rebuilt = false;

    for (let round = 0; round < 2; round++) {
      const pending = vps.filter((x) => !x.done);
      if (!pending.length) break;

      await Promise.all(pending.map(async (x) => {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          try {
            await captureAttempt(route, x.vp);
            x.done = true;
            return;
          } catch (err) {
            const msg = String((err && err.message) || err).slice(0, 160);
            if (!isSessionGone(err)) {
              // Hard failure (render/handshake problem) - retry same session.
              console.log(`   ⚠️ ${route.name} [${x.vp.name}] attempt ${attempt}/${MAX_ATTEMPTS}: ${msg}`);
              if (attempt < MAX_ATTEMPTS) await sleep(1200);
              continue;
            }
            x.sessionLost = true;
            console.log(`   ♻️ ${route.name} [${x.vp.name}] session lost: ${msg}`);
            return; // handled at the round level (rebuild once)
          }
        }
        x.failedReasons.push('max attempts');
      }));

      if (!pending.some((x) => x.sessionLost) || rebuilt) break;

      console.log('   ♻️ Rebuilding browser session (one login) and retrying...');
      try {
        await buildSession();
        rebuilt = true;
      } catch (err) {
        console.error(`   ♻️ Session rebuild failed: ${err.message}`);
        break;
      }
      // Reset the pending items' states for a clean retry round.
      for (const x of pending) x.sessionLost = undefined;
    }

    for (const x of vps) if (!x.done) { failed += 1; }
    // A route that failed on EVERY viewport used to just increment 'failed'
    // and leave no directory - which is how warden-bot / warden-youtube
    // slipped out of an earlier full audit undetected. Name it explicitly.
    if (vps.length && vps.every((x) => !x.done)) {
      console.log(`   ⚠️ ROUTE NOT CAPTURED AT ALL: ${route.name} (${route.path}) - all viewports failed; does the page exist/render?`);
    }
  }

  if (browser) await browser.close().catch(() => {});
  console.log(`\n🏁 Done. ${captured} captures saved to visual-loop/screenshots/audit-${ts}/ (${failed} failed).`);
})().catch((err) => {
  console.error(`❌ Fatal: ${err.message}`);
  process.exit(1);
});
