/**
 * Decider probe: run the REAL browserless /function path (the one the frame
 * pipeline uses) against a clip, and return a screenshot from INSIDE that
 * /function page so we can see whether the /function session differs from the
 * CDP connection (which provably plays the clip).
 */
const axios = require('axios');
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const BASE = (process.env.BROWSERLESS_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.BROWSERLESS_TOKEN || '';
const URL = process.argv[2] || 'https://www.twitch.tv/vimvsnano/clip/ShinyBeautifulChickpeaNotATK-PjxOE2MPTATobaGa';
const OUT = path.join(__dirname, '..', 'data', 'clip-probe');

const code = `export default async ({ page, context }) => {
  await page.setViewport({ width: 1280, height: 720 });
  await page.goto(context.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForFunction(function () { return !!document.querySelector('video'); }, { timeout: 20000 }).catch(function () {});
  await page.mouse.click(640, 360).catch(function () {});
  await page.evaluate(function () { var v = document.querySelector('video'); if (v) { v.muted = true; v.playsInline = true; try { v.play(); } catch (e) {} } });
  await new Promise(function (r) { setTimeout(r, 3000); });
  var shot = null;
  try { shot = await page.screenshot({ type: 'jpeg', quality: 50 }).then(function (b) { return b.toString('base64'); }); } catch (e) {}
  var st = await page.evaluate(function () {
    var v = document.querySelector('video');
    return {
      title: document.title, url: location.href.slice(0, 120),
      webdriver: !!navigator.webdriver,
      readyState: v ? v.readyState : null, paused: v ? v.paused : null,
      t: v ? v.currentTime : null, d: v && isFinite(v.duration) ? v.duration : null,
      w: v ? v.videoWidth : null, h: v ? v.videoHeight : null,
      src: v ? String(v.currentSrc || '').slice(0, 80) : null
    };
  });
  return { st: st, shot: shot };
};`;

const launch = {
  stealth: 'true',
  headless: 'new',
  launch: JSON.stringify({
    args: [
      '--window-size=1920,1080', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled',
    ],
  }),
};

async function post(qs) {
  return axios.post(`${BASE}/function${qs ? `?${qs}` : ''}`, { code, context: { url: URL } }, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    timeout: 90000,
  });
}

(async () => {
  let res;
  try {
    res = await post(new URLSearchParams(launch).toString());
  } catch (e) {
    console.log('with-launch failed:', e.response?.status, JSON.stringify(e.response?.data || {}).slice(0, 200));
    res = await post('');
  }
  console.log('HTTP', res.status);
  const d = res.data || {};
  console.log('state:', JSON.stringify(d.st || d.error || d, null, 2).slice(0, 900));
  if (d.shot) {
    const file = path.join(OUT, 'from-function.jpeg');
    fs.writeFileSync(file, Buffer.from(d.shot, 'base64'));
    console.log('📁 saved screenshot:', file);
  }
})().catch((e) => { console.error('FATAL', e.response?.status, e.message); process.exit(1); });
