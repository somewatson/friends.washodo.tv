/**
 * Recording probe — validate browserless's screen-recording API on THIS
 * instance (docs.browserless.io/examples/screen-recording):
 *   connectOverCDP(ws?record=true&headless=false&stealth) → reuse the
 *   connection's own page → Browserless.startRecording → play the clip →
 *   stopRecording (base64) → WebM → (ffmpeg frames when available on host).
 */
const { chromium } = require('playwright');
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const CLIP_URL = process.argv[2] || 'https://www.twitch.tv/vimvsnano/clip/ShinyBeautifulChickpeaNotATK-PjxOE2MPTATobaGa';
const BROWSERLESS_URL = process.env.BROWSERLESS_URL || 'http://192.168.1.166:3500';
const BROWSERLESS_TOKEN = process.env.BROWSERLESS_TOKEN || '';
const OUT_DIR = path.join(__dirname, '..', 'data', 'clip-probe');

function wsRec() {
  const base = BROWSERLESS_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${base}?token=${encodeURIComponent(BROWSERLESS_TOKEN)}&headless=false&stealth&record=true`;
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let browser = null;
  try {
    browser = await chromium.connectOverCDP(wsRec());
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error('no context on the recording session');
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});

    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Browserless.startRecording');
    console.log('▶ started recording (Browserless.startRecording)');

    await page.goto(CLIP_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => console.log('  ⚠ goto:', e.message));
    await page.waitForSelector('video', { timeout: 20000 }).catch(() => {});
    await page.evaluate(() => { const v = document.querySelector('video'); if (v) { v.muted = true; v.playsInline = true; } }).catch(() => {});
    await page.mouse.move(640, 360).catch(() => {});
    await page.mouse.click(640, 360).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    await page.mouse.click(640, 360).catch(() => {});
    await page.evaluate(() => { const v = document.querySelector('video'); if (v) { try { v.play(); } catch {} } }).catch(() => {});
    // Let the clip play ~8s (the clip is 30s; 8s covers several real frames).
    await new Promise((r) => setTimeout(r, 8000));
    const st = await page.evaluate(() => {
      const v = document.querySelector('video');
      return v ? { ready: v.readyState, paused: v.paused, t: v.currentTime, w: v.videoWidth } : null;
    }).catch(() => null);
    console.log('playback at stop:', JSON.stringify(st));

    const out = await cdp.send('Browserless.stopRecording', { encoding: 'base64' });
    const buf = Buffer.from(String(out?.value || ''), 'base64');
    const webmFile = path.join(OUT_DIR, 'recording.webm');
    fs.writeFileSync(webmFile, buf);
    console.log(`📁 recording saved: ${webmFile} (${buf.length} bytes)`);
    const isWebM = buf.length > 4 && buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    console.log(`   EBML header (WebM)? ${isWebM ? 'yes ✓' : 'NO — first 4 bytes ' + buf.subarray(0, 4).toString('hex')}`);

    // Extract one frame with host ffmpeg when available (real extraction happens in-container).
    const { execFile } = require('child_process');
    execFile('ffmpeg', ['-y', '-ss', '2', '-i', webmFile, '-frames:v', '1', path.join(OUT_DIR, 'recording-frame.png')], { timeout: 25000 }, (err, _so, se) => {
      if (err) console.log('   (host ffmpeg frame extract skipped:', err.message + ')');
      else console.log('📁 frame: ' + path.join(OUT_DIR, 'recording-frame.png'));
    });
  } catch (e) {
    if (String(e?.message || '').toLowerCase().includes('command not found') || /startrecording/i.test(String(e?.message || ''))) {
      console.log('❌ Recording extension NOT available on this instance:', e.message);
    } else {
      console.log('❌ Probe failed:', e.message);
    }
    process.exit(1);
  } finally {
    if (browser) { try { await browser.close(); } catch { /* best effort */ } }
  }
})();
