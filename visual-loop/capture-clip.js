/**
 * One-off: browserless capture of a public clip page (for layout QA).
 *
 * Usage: node visual-loop/capture-clip.js [clipPath]
 *   - clipPath optional (/clip/<id>); default: first saved clip found on /clips.
 * Writes to visual-loop/screenshots/clip-check/<vp>/… (mirror to latest/).
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const APP_URL = (process.env.APP_URL || 'https://washodofriends.somewatson.com').replace(/\/$/, '');
const BROWSERLESS_URL = process.env.BROWSERLESS_URL || 'http://192.168.1.166:3500';
const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN || '';

const OUT = path.join(__dirname, 'screenshots', 'clip-check');
const VIEWPORTS = [
  { name: 'desktop', width: 1920, height: 1080 },
  { name: 'mobile', width: 375, height: 667 },
];

function browserlessWs() {
  return BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://') + `?token=${BROWSERLESS_TOKEN}`;
}

(async () => {
  if (!BROWSERLESS_TOKEN) { console.error('❌ BROWSERLESS_TOKEN is not set in .env'); process.exit(1); }

  let clipPath = process.argv[2];
  if (!clipPath) {
    const res = await fetch(`${APP_URL}/clips`).catch(() => null);
    if (!res || !res.ok) { console.error(`❌ /clips unreachable (${res ? 'HTTP ' + res.status : 'no response'}) at ${APP_URL}`); process.exit(1); }
    const html = await res.text();
    const m = html.match(/href="(\/clip\/[^"#]+)"/);
    if (!m) { console.error('❌ /clips has no saved clips yet (href /clip/… not found)'); process.exit(1); }
    clipPath = m[1];
  }
  const url = `${APP_URL}${clipPath}`;
  console.log(`🎯 Capturing ${url}`);

  const browser = await chromium.connectOverCDP(browserlessWs());
  const context = await browser.newContext({
    userAgent: 'WashodoWard-VisualLoop-Bot/1.0',
    viewport: { width: VIEWPORTS[0].width, height: VIEWPORTS[0].height },
  });
  await context.setExtraHTTPHeaders({ 'Cache-Control': 'no-cache', 'ngrok-skip-browser-warning': 'true' });

  for (const vp of VIEWPORTS) {
    const dir = path.join(OUT, vp.name);
    fs.mkdirSync(dir, { recursive: true });
    const page = await context.newPage();
    await page.setViewportSize({ width: vp.width, height: vp.height });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.width <= 768 });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(1200); // let the video poster/frames settle
    const base = `${vp.name}-${clipPath.replace(/[^a-zA-Z0-9]+/g, '-')}`;
    await Promise.all([
      page.screenshot({ path: path.join(dir, `${base}.png`), fullPage: true }),
      page.screenshot({ path: path.join(dir, `${base}-viewport.png`), fullPage: false }),
    ]);
    console.log(`   ✅ ${vp.name} -> ${path.relative(__dirname, path.join(dir, `${base}-viewport.png`))}`);
    await page.close();
  }

  await browser.close().catch(() => {});
  console.log('🏁 done');
})().catch((err) => { console.error(`❌ Fatal: ${err.message}`); process.exit(1); });
