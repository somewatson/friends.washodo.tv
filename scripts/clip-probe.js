/**
 * Clip player probe — drive a Twitch clip page in the Browserless headless
 * browser via CDP (the same connection the visual loop uses), press play with
 * the mouse, wait, and screenshot each stage so we can SEE whether the player
 * is actually loading/decoding video in a headless session.
 *
 * Usage:
 *   node scripts/clip-probe.js [clip-url]
 *
 * Screenshots + a state timeline land in data/clip-probe/.
 */
const { chromium } = require('playwright');
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const CLIP_URL = process.argv[2] || 'https://www.twitch.tv/vimvsnano/clip/ShinyBeautifulChickpeaNotATK-PjxOE2MPTATobaGa';
const BROWSERLESS_URL = process.env.BROWSERLESS_URL || 'http://192.168.1.166:3500';
const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN || '';
const OUT_DIR = path.join(__dirname, '..', 'data', 'clip-probe');

function browserlessWs() {
  return BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://') + `?token=${BROWSERLESS_TOKEN}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Read the video/player state straight from the DOM (not a guess). */
function readState() {
  return {
    title: document.title,
    url: location.href.slice(0, 200),
    webdriver: !!navigator.webdriver,
    hasVideo: !!document.querySelector('video'),
    videos: document.querySelectorAll('video').length,
    readyState: (() => { const v = document.querySelector('video'); return v ? v.readyState : null; })(),
    networkState: (() => { const v = document.querySelector('video'); return v ? v.networkState : null; })(),
    paused: (() => { const v = document.querySelector('video'); return v ? v.paused : null; })(),
    currentTime: (() => { const v = document.querySelector('video'); return v ? v.currentTime : null; })(),
    duration: (() => { const v = document.querySelector('video'); return v && isFinite(v.duration) ? v.duration : null; })(),
    videoWidth: (() => { const v = document.querySelector('video'); return v ? v.videoWidth : null; })(),
    videoHeight: (() => { const v = document.querySelector('video'); return v ? v.videoHeight : null; })(),
    src: (() => { const v = document.querySelector('video'); return v ? String(v.currentSrc || v.src || '').slice(0, 160) : null; })(),
    textVisible: document.body ? document.body.innerText.slice(0, 300).replace(/\s+/g, ' ') : '',
  };
}

(async () => {
  if (!BROWSERLESS_TOKEN) { console.error('BROWSERLESS_TOKEN is not set in .env'); process.exit(1); }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const timeline = [];
  const shot = async (page, label) => {
    const file = path.join(OUT_DIR, `${label}.png`);
    await page.screenshot({ path: file }).catch((e) => console.log(`  ⚠ screenshot ${label} failed: ${e.message}`));
    return file;
  };
  const step = async (page, label) => {
    let s = null;
    try { s = await page.evaluate(readState); } catch (e) { s = { evaluateError: e.message }; }
    timeline.push({ label, ...s });
    console.log(`\n── ${label}`);
    console.log(JSON.stringify(s, null, 2));
    return s;
  };

  console.log(`▶ Clip probe — ${CLIP_URL}`);
  console.log(`  Browserless: ${BROWSERLESS_URL} · output: ${OUT_DIR}\n`);

  const browser = await chromium.connectOverCDP(browserlessWs());
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 720 },
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }).catch(() => {});

  // 1. Load
  await page.goto(CLIP_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => console.log(`  ⚠ goto: ${e.message}`));
  await page.waitForSelector('video', { timeout: 20000 }).then(() => console.log('  ✓ <video> element appeared')).catch(() => console.log('  … no <video> element within 20s'));
  await step(page, '01-after-load');
  const f1 = await shot(page, '01-after-load');
  await sleep(3000);
  await step(page, '02-loaded-3s');
  const f2 = await shot(page, '02-loaded-3s');

  // 2. Mute + try autoplay, then mouse-click the middle of the player.
  await page.evaluate(() => {
    const v = document.querySelector('video');
    if (v) { v.muted = true; v.playsInline = true; }
  }).catch(() => {});
  await page.mouse.move(640, 360);
  await page.mouse.click(640, 360).catch((e) => console.log(`  ⚠ click: ${e.message}`));
  await sleep(1500);
  await page.mouse.click(640, 360).catch(() => {});
  await page.evaluate(() => {
    const v = document.querySelector('video');
    if (v) { try { return v.play(); } catch (e) { return Promise.reject(e); } }
    return null;
  }).catch((e) => console.log(`  ⚠ play(): ${e.message}`));
  await sleep(2000);
  await step(page, '03-after-click-play');
  const f3 = await shot(page, '03-after-click-play');

  // 3. Space bar (most players toggle play/pause) + one more click.
  await page.keyboard.press('Space').catch(() => {});
  await sleep(2500);
  await page.keyboard.press('Space').catch(() => {});
  await sleep(2000);
  await step(page, '04-spacebar');
  const f4 = await shot(page, '04-spacebar');

  // 4. A few seconds later — did the time advance / frame decode?
  await sleep(5000);
  await step(page, '05-later');
  const f5 = await shot(page, '05-later');

  fs.writeFileSync(path.join(OUT_DIR, 'state.json'), JSON.stringify(timeline, null, 2));
  const summary = timeline.map((t) => `${t.label}: video=${t.hasVideo && t.videos} ready=${t.readyState} paused=${t.paused} t=${t.currentTime?.toFixed(2)}/${t.duration?.toFixed(2) || '?'} src=${t.src || 'none'}`).join('\n');
  fs.writeFileSync(path.join(OUT_DIR, 'summary.txt'), `${CLIP_URL}\n\n${summary}\n`);
  console.log(`\n📁 Saved:\n${[f1, f2, f3, f4, f5].map((f) => `  - ${f}`).join('\n')}\n  - ${OUT_DIR}/state.json\n  - ${OUT_DIR}/summary.txt`);

  await browser.close().catch(() => {});
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
