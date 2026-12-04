/**
 * Dependency-free PNG downscaler for vision-agent image copies.
 *
 * The vision subagent reads screenshots, and its cost scales with image size
 * (Qwen-VL lays images out on ~28px patches, so tokens ~= (w/28)*(h/28) per
 * image; the llama.cpp server caps this with IMAGE_MAX_TOKENS). Full-page
 * captures are wide AND tall (e.g. 1920x4000+ on desktop), which would eat the
 * whole token budget. This module decodes a PNG with Node's built-in zlib, box-
 * downscales it to a width cap, and re-encodes a fresh PNG - no native deps.
 *
 * Limitations (fine for screenshots from Playwright/browserless):
 *   - 8-bit RGB (color type 2) and RGBA (color type 6), non-interlaced only.
 *   - The original full-page PNG is kept as the archive copy; this writes the
 *     downscaled vision copy alongside (suffix -1024.png).
 *
 * Usage (CLI):
 *   node visual-loop/resize-png.js <src> <out> [maxWidth=1024] [maxHeight=0]
 *   Resizes only when the source exceeds the caps; otherwise copies the file.
 */
const fs = require('fs');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Read just the IHDR dims (cheap pre-check; no full decode). */
function pngSizeSync(filePath) {
  const buf = fs.readFileSync(filePath);
  assertPng(buf);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function assertPng(buf) {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG file');
}

/** Decode a non-interlaced 8-bit RGB/RGBA PNG into a flat RGBA buffer. */
function decodePng(buf) {
  assertPng(buf);
  let width = 0;
  let height = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (interlace !== 0) throw new Error(`interlaced PNG unsupported (interlace=${interlace})`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error(`unsupported color type ${colorType} (need RGB or RGBA)`);
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('PNG data truncated');

  const rgba = Buffer.alloc(width * height * 4);
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const off = y * (stride + 1);
    const filter = raw[off];
    const row = raw.subarray(off + 1, off + 1 + stride);
    const out = Buffer.allocUnsafe(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      switch (filter) {
        case 0: break;
        case 1: v = (v + a) & 0xff; break;
        case 2: v = (v + b) & 0xff; break;
        case 3: v = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
          break;
        }
        default: throw new Error(`bad PNG scanline filter ${filter}`);
      }
      out[x] = v;
    }
    out.copy(prev, 0, 0, stride);
    for (let x = 0; x < width; x++) {
      const si = x * channels;
      const di = (y * width + x) * 4;
      rgba[di] = out[si];
      rgba[di + 1] = out[si + 1];
      rgba[di + 2] = out[si + 2];
      rgba[di + 3] = channels === 4 ? out[si + 3] : 255;
    }
  }
  return { width, height, rgba };
}

/** Box (area-average) downscale. Good enough for a vision copy at these ratios. */
function scaleRgba(rgba, w, h, nw, nh) {
  const out = Buffer.alloc(nw * nh * 4);
  const xr = w / nw;
  const yr = h / nh;
  for (let y = 0; y < nh; y++) {
    const sy0 = Math.floor(y * yr);
    const sy1 = Math.min(h - 1, Math.floor((y + 1) * yr));
    for (let x = 0; x < nw; x++) {
      const sx0 = Math.floor(x * xr);
      const sx1 = Math.min(w - 1, Math.floor((x + 1) * xr));
      let r = 0; let g = 0; let b = 0; let a = 0; let n = 0;
      for (let yy = sy0; yy <= sy1; yy++) {
        for (let xx = sx0; xx <= sx1; xx++) {
          const i = (yy * w + xx) * 4;
          r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; a += rgba[i + 3]; n++;
        }
      }
      const o = (y * nw + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return out;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, t, data, crc]);
}

/** Encode RGBA as a filtered-free 8-bit PNG (deflate handles the redundancy). */
function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // non-interlaced
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * Downscale srcPath PNG so it fits within maxWidth/maxHeight (0 = unbounded),
 * writing outPath. Copies when no scaling is needed. Returns the output dims.
 */
function resizePngSync(srcPath, outPath, maxWidth = 1024, maxHeight = 0) {
  const { width: w, height: h } = pngSizeSync(srcPath);
  let nw = w;
  let nh = h;
  if (maxWidth > 0 && w > maxWidth) {
    nw = maxWidth;
    nh = Math.max(1, Math.round((h * maxWidth) / w));
  }
  if (maxHeight > 0 && nh > maxHeight) {
    const s = maxHeight / nh;
    nh = maxHeight;
    nw = Math.max(1, Math.round(nw * s));
  }
  if (nw >= w && nh >= h) {
    fs.copyFileSync(srcPath, outPath);
    return { width: w, height: h, resized: false };
  }
  const src = decodePng(fs.readFileSync(srcPath));
  const rgba = scaleRgba(src.rgba, w, h, nw, nh);
  fs.writeFileSync(outPath, encodePng(nw, nh, rgba));
  return { width: nw, height: nh, resized: true };
}

if (require.main === module) {
  const [, , src, out, maxWidthArg, maxHeightArg] = process.argv;
  if (!src || !out) {
    console.error('usage: node visual-loop/resize-png.js <src.png> <out.png> [maxWidth=1024] [maxHeight=0]');
    process.exit(1);
  }
  try {
    const r = resizePngSync(src, out, parseInt(maxWidthArg || '1024', 10), parseInt(maxHeightArg || '0', 10));
    console.log(`${r.resized ? 'resized' : 'copied'}: ${src} (${r.width}x${r.height}) -> ${out}`);
  } catch (err) {
    console.error(`❌ resize failed: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { resizePngSync, pngSizeSync };
