/**
 * Programmatic layout audit: overflow, contrast, tap-targets.
 *
 * Drives the real browser (browserless) against APP_URL like local-capture.js
 * (one session + one login, a page per viewport in parallel) but instead of
 * screenshots it MEASURES the rendered layout and reports objective problems:
 *   - horizontal overflow: doc.scrollWidth vs viewport, + the widest offenders
 *   - contrast: computed color/backgroundColor of key components, with WCAG
 *     ratios computed here (AAA/AA/FAIL thresholds)
 *   - tap targets: interactive elements shorter than 44px (mobile guideline)
 *
 * Usage: node visual-loop/layout-audit.js [route]
 * Env: same as local-capture.js (APP_URL, BROWSERLESS_*, ADMIN_*, TEST_USERNAME).
 */
const { chromium } = require('playwright');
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

const CORE_ROUTES = [
  { name: 'home', path: '/', dataRoute: 'status' },
  { name: 'public-profile', path: `/streamer/${TEST_USERNAME}`, dataRoute: 'streamer-detail' },
  { name: 'about', path: '/about', dataRoute: 'about' },
  { name: 'privacy', path: '/privacy', dataRoute: 'privacy' },
  { name: 'terms', path: '/terms', dataRoute: 'terms' },
  { name: 'pricing', path: '/pricing', dataRoute: 'pricing' },
  { name: 'digest', path: '/digest', dataRoute: 'digest' },
  { name: 'clips', path: '/clips', dataRoute: 'clips' },
  { name: 'account', path: '/account', dataRoute: 'account' },
];

function browserlessWs() {
  return BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://') + `?token=${BROWSERLESS_TOKEN}`;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function discoverWardenRoutes() {
  const res = await fetch(`${APP_URL}/api/visual-loop/routes`);
  const manifest = await res.json();
  return Object.entries(manifest || {})
    .filter(([name]) => name !== 'warden-dashboard')
    .map(([name, routePath]) => ({ name, path: String(routePath), dataRoute: name, requireAuth: true }));
}

async function login(page) {
  await page.goto(`${APP_URL}/warden-gate`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="username"]', ADMIN_USER);
  await page.fill('input[name="password"]', ADMIN_PASS);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);
  if (page.url().includes('warden-gate')) throw new Error('login failed');
}

async function ensureLoaded(page, expectedDataRoute) {
  const deadline = Date.now() + 6000;
  for (;;) {
    const ready = await page.evaluate(() => Boolean(document.body && document.body.getAttribute('data-loaded') === 'true')).catch(() => false);
    if (ready) break;
    if (Date.now() > deadline) throw new Error('not loaded: ' + (await page.evaluate(() => location.pathname).catch(() => '?')));
    await sleep(250);
  }
  const actual = await page.evaluate(() => document.body.getAttribute('data-route'));
  if (expectedDataRoute && actual !== expectedDataRoute) {
    throw new Error(`Route handshake mismatch: expected data-route="${expectedDataRoute}", got "${actual}"`);
  }
}

async function applyViewport(page, vp) {
  // See local-capture.js: both setViewportSize (screenshot size) AND CDP
  // Emulation.setDeviceMetricsOverride (real CSS layout width so the mobile
  // media queries apply) are required on CDP-connected browserless.
  await page.setViewportSize({ width: vp.width, height: vp.height });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 1,
    mobile: vp.width <= 768,
  });
}

const MEASURE = () => {
  const out = { overflowX: 0, scrollWidth: 0, clientWidth: 0, widest: [], colors: [], smallTargets: [] };
  out.scrollWidth = document.documentElement.scrollWidth;
  out.clientWidth = document.documentElement.clientWidth;
  out.overflowX = out.scrollWidth - out.clientWidth;
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.right > window.innerWidth + 2 && r.width > 40) {
      // Is the element inside a scroll/clip wrapper? Then it scrolls internally
      // and is not page-level overflow.
      let node = el.parentElement;
      let contained = false;
      while (node) {
        const ox = getComputedStyle(node).overflowX;
        if (['auto', 'scroll', 'hidden', 'clip'].includes(ox)) { contained = true; break; }
        node = node.parentElement;
      }
      out.widest.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 50), right: Math.round(r.right), width: Math.round(r.width), contained });
      if (out.widest.length >= 6) break;
    }
  }
  // --- Contrast, alpha-aware -------------------------------------------
  // Effective background = composite every semi-transparent layer from the
  // element up the ancestor chain over an opaque white page backdrop (the
  // light "rice paper" theme). This is how the browser actually paints, so a
  // tint like rgba(182,0,118,0.07) blends to a near-white pink instead of
  // being treated as opaque magenta (which made .nav-item.active "FAIL" with
  // ratio 1 on every warden page).
  const parseRgba = (s) => {
    const m = String(s).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const nums = m[1].split(/[,\s/]+/).map(Number).filter((n) => Number.isFinite(n));
    if (nums.length < 3) return null;
    return { r: nums[0], g: nums[1], b: nums[2], a: nums.length > 3 ? nums[3] : 1 };
  };
  const compositeUnder = (top, under) => {
    const a = top.a + under.a * (1 - top.a);
    if (a === 0) return { ...under };
    return {
      r: (top.r * top.a + under.r * under.a * (1 - top.a)) / a,
      g: (top.g * top.a + under.g * under.a * (1 - top.a)) / a,
      b: (top.b * top.a + under.b * under.a * (1 - top.a)) / a,
      a,
    };
  };
  const effectiveBg = (el) => {
    const layers = [];
    let node = el;
    const seen = new Set();
    while (node && node.nodeType === 1 && !seen.has(node)) {
      seen.add(node);
      const p = parseRgba(getComputedStyle(node).backgroundColor);
      if (p && p.a > 0) layers.push(p);
      node = node.parentElement;
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 }; // assumed page backdrop
    for (let i = layers.length - 1; i >= 0; i--) acc = compositeUnder(layers[i], acc);
    return `rgb(${Math.round(acc.r)}, ${Math.round(acc.g)}, ${Math.round(acc.b)})`;
  };
  for (const s of ['body', '.page-header h2', 'th', '.table-responsive td', '.nav-item', '.nav-item.active', '.sidebar-header h1', '.btn-primary', '.btn-success', '.btn-danger', '.status-pill', '.switch > .slider', 'input', '.card', '.main-header', '.logo', '.main-nav a', '.link-card', '.link-icon', '.link-name', '.link-subs', '.stat', '.stat-youtube', '.youtube-hint', '.detail-username', '.detail-tagline', '.detail-status-label', '.streamer-card', '.user-tagline']) {
    const el = document.querySelector(s);
    if (!el) continue;
    const cs = getComputedStyle(el);
    // Contrast only means something where there is text to read.
    const hasText = Boolean((el.textContent || '').trim());
    out.colors.push({ sel: s, color: cs.color, bg: cs.backgroundColor, effectiveBg: effectiveBg(el), weight: cs.fontWeight, size: cs.fontSize, hasText });
  }
  for (const el of document.querySelectorAll('a, button, input, select, label.switch')) {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.height < 40 && el.offsetParent !== null) {
      out.smallTargets.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 50), h: Math.round(r.height) });
      if (out.smallTargets.length >= 8) break;
    }
  }
  return out;
};

// WCAG contrast from rgb triples.
function lum(rgb) {
  const ch = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
}
function parseRgb(str) {
  const m = String(str).match(/\d+(\.\d+)?/g);
  if (!m) return null;
  const v = m.slice(0, 3).map(Number);
  return (v[0] || v[1] || v[2]) ? v : null;
}
function ratio(a, b) {
  const la = lum(a), lb = lum(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}
function grade(r) { return r >= 7 ? 'AAA' : r >= 4.5 ? 'AA' : r >= 3 ? 'LARGE-OK' : 'FAIL'; }

(async () => {
  if (!BROWSERLESS_TOKEN) { console.error('❌ BROWSERLESS_TOKEN missing'); process.exit(1); }
  let routes = [...CORE_ROUTES, ...(await discoverWardenRoutes())];
  // Admin per-streamer detail (/warden/streamers/:username): dynamic route the
  // manifest can't express - audit it with a real tracked streamer.
  routes.push({
    name: 'warden-streamer-detail',
    path: `/warden/streamers/${TEST_USERNAME}`,
    dataRoute: 'warden-streamer-detail',
    requireAuth: true,
  });
  const targetArg = process.argv[2];
  if (targetArg) {
    const wanted = new Set(targetArg.split(',').map((s) => s.trim()).filter(Boolean));
    routes = routes.filter((r) => wanted.has(r.name));
  }

  let browser, context;
  async function build() {
    if (browser) await browser.close().catch(() => {});
    browser = await chromium.connectOverCDP(browserlessWs());
    context = await browser.newContext({ userAgent: 'WashodoWard-LayoutAudit/1.0' });
    await context.setExtraHTTPHeaders({ 'ngrok-skip-browser-warning': 'true', 'Cache-Control': 'no-cache' });
    if (routes.some((r) => r.requireAuth)) {
      const p = await context.newPage();
      await login(p);
      await p.close();
    }
  }
  await build();

  for (const route of routes) {
    const results = await Promise.all(VIEWPORTS.map(async (vp) => {
      const page = await context.newPage();
      await applyViewport(page, vp);
      await page.goto(`${APP_URL}${route.path}`, { waitUntil: 'domcontentloaded' });
      await ensureLoaded(page, route.dataRoute);
      const m = await page.evaluate(MEASURE);
      await page.close();
      // grade contrasts (against the effective background)
      const contrast = m.colors.map((c) => {
        if (c.hasText === false) return { ...c, note: 'no text (empty/drawn via pseudo-element)' };
        const a = parseRgb(c.color), b = parseRgb(c.effectiveBg || c.bg);
        if (!a || !b) return { ...c, note: 'n/a' };
        const r = ratio(a, b);
        return { ...c, ratio: +r.toFixed(2), grade: grade(r) };
      });
      const fails = contrast.filter((c) => c.grade === 'FAIL');
      const uncontained = m.widest.filter((w) => !w.contained);
      return {
        vp: vp.name,
        overflowX: m.overflowX,
        realOverflow: m.overflowX > 0 && uncontained.length > 0,
        widest: uncontained,
        allWide: m.widest,
        contrastFails: fails.map((f) => `${f.sel} ${f.color} on ${f.effectiveBg || f.bg} = ${f.ratio}`),
        smallTargets: m.smallTargets.length,
        smallTargetSample: m.smallTargets.slice(0, 3),
      };
    }));

    console.log(`\n══ ${route.name} ══`);
    for (const r of results) {
      const flags = [];
      if (r.realOverflow) flags.push(`OVERFLOW ${r.overflowX}px`);
      if (r.contrastFails.length) flags.push(`CONTRAST(${r.contrastFails.length})`);
      if (r.smallTargets > 0) flags.push(`TAPS(${r.smallTargets})`);
      console.log(`  [${r.vp}] ${flags.length ? '⚠️ ' + flags.join(' ') : '✓'}`);
      for (const w of r.widest) console.log(`      ⚠️ wide: <${w.tag} class="${w.cls}"> right=${w.right} width=${w.width}`);
      for (const w of r.allWide) console.log(`      wide: <${w.tag} class="${w.cls}"> right=${w.right} width=${w.width}${w.contained ? ' (contained)' : ''}`);
      for (const f of r.contrastFails) console.log(`      contrast: ${f}`);
      if (r.smallTargets) console.log(`      small taps: ${JSON.stringify(r.smallTargetSample)}`);
    }
  }
  if (browser) await browser.close().catch(() => {});
  console.log('\n🏁 Layout audit complete.');
})().catch((err) => { console.error('❌ Fatal:', err.message); process.exit(1); });
