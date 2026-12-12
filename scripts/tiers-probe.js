/** Verify the production tier ladder (A screenies → C screencast) live: saves
 *  what browserlessFrames would return for this clip. */
const { chromium } = require('playwright');
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const CLIP_URL = process.argv[2] || 'https://www.twitch.tv/vimvsnano/clip/ShinyBeautifulChickpeaNotATK-PjxOE2MPTATobaGa';
const BROWSERLESS_URL = process.env.BROWSERLESS_URL || 'http://192.168.1.166:3500';
const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN || '';
const OUT = path.join(__dirname, '..', 'data', 'clip-probe', 'tiers');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ws() {
  return BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://') + `?token=${encodeURIComponent(BROWSERLESS_TOKEN)}`;
}

async function seekShot(page, video, frac) {
  await page.evaluate((f) => { const v = document.querySelector('video'); if (!v) return; const d = v.duration && isFinite(v.duration) ? v.duration : 30; v.currentTime = Math.max(0, Math.min(d, d * f)); }, frac).catch(() => {});
  await sleep(900);
  try { const b = await video.screenshot(); return b && b.length ? Buffer.from(b) : null; } catch { return null; }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.connectOverCDP(ws());
  try {
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 720 },
    });
    const page = await context.newPage();
    await page.goto(CLIP_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => console.log('  ⚠ goto', e.message));
    await page.waitForSelector('video', { timeout: 20000 }).catch(() => {});
    await page.evaluate(() => { const v = document.querySelector('video'); if (v) { v.muted = true; v.playsInline = true; } }).catch(() => {});
    await page.mouse.click(640, 360).catch(() => {});
    await sleep(1500);
    await page.mouse.click(640, 360).catch(() => {});
    await page.evaluate(() => { const v = document.querySelector('video'); if (v) { try { v.play(); } catch {} } }).catch(() => {});
    await sleep(3500);

    const video = page.locator('video');
    let got = 0;
    for (const frac of [0.25, 0.5, 0.75]) {
      const buf = await seekShot(page, video, frac);
      if (buf && buf.length > 1000) {
        got += 1;
        fs.writeFileSync(path.join(OUT, `tierA-${frac * 100}.png`), buf);
        console.log(`  ✓ tier A @${frac * 100}%: ${Math.round(buf.length / 1024)} KB`);
      } else {
        console.log(`  ✗ tier A @${frac * 100}%: empty (${buf ? buf.length : 0} bytes)`);
      }
    }
    if (got === 3) { console.log('TIER A PRODUCES ALL 3 — production will stop here'); return; }

    // Tier C
    const cdp = await context.newCDPSession(page);
    const cap = [];
    cdp.on('Page.screencastFrame', (m) => { if (m && m.data) cap.push(String(m.data)); if (m && m.sessionId) cdp.send('Page.screencastFrameAck', { sessionId: m.sessionId }).catch(() => {}); });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
    const ends = [];
    for (const frac of [0.25, 0.5, 0.75]) {
      await page.evaluate((f) => { const v = document.querySelector('video'); if (!v) return; const d = v.duration && isFinite(v.duration) ? v.duration : 30; v.currentTime = Math.max(0, Math.min(d, d * f)); }, frac).catch(() => {});
      await sleep(1500);
      ends.push(cap.length);
    }
    await sleep(400);
    await cdp.send('Page.stopScreencast').catch(() => {});
    const labels = ['a', 'b', 'c'];
    ends.forEach((end, i) => {
      const j = cap[end - 1];
      if (j) {
        fs.writeFileSync(path.join(OUT, `tierC-${labels[i]}.jpg`), Buffer.from(j, 'base64'));
        console.log(`  ✓ tier C sample ${i + 1}: ${Math.round(Buffer.from(j, 'base64').length / 1024)} KB`);
      } else console.log(`  ✗ tier C sample ${i + 1}: none`);
    });
    console.log(`  (tier C buffered ${cap.length} screencast frames)`);
  } finally {
    await browser.close().catch(() => {});
  }
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
