#!/usr/bin/env node
/**
 * 1:1 Headless Chrome (Blink Page.printToPDF) Visual Differential Parity Harness
 * for `bloodpdf`.
 *
 * Zero external npm dependencies — uses only Node.js built-ins (native WebSocket,
 * fetch, zlib, child_process), local Headless Chrome via CDP, and `pdftoppm`.
 *
 * Corpus (4 groups, 31 cases):
 *   1. All 13 `web/presets.js` presets (invoice, report, showcase, catalog,
 *      telemetry, resume, spec, ticket, multilingual, stress50, stress100,
 *      rtl-arabic, world-scripts)
 *   2. The 4 real-world QA fixtures (01-turkish-efatura, 02-multipage-contract,
 *      03-financial-ledger, 04-receipt-shipping) when present
 *   3. The 3 rich QA reports (report-a-annual-all-elements, report-b-image-catalog,
 *      report-c-telemetry-lab) loaded from BLOODPDF_RICH_QA_DIR when present, with
 *      self-contained programmatic JPEG + RGBA PNG fallbacks for CI
 *   4. 11 targeted CSS & I18n 1:1 parity micro-tests embedded in this script
 *
 * Usage:
 *   node scripts/chrome-parity.mjs [options]
 *     --filter <pat>   Comma-separated substrings to filter case ids or groups
 *     --out <dir>      Output directory for PDFs, PNGs, diffs, report.json
 *     --dpi <num>      Rasterization DPI for pdftoppm (default: 150)
 *     --json           Print JSON report to stdout (progress logs go to stderr)
 *     --ci             Fast CI smoke gate (non-zero exit if page counts or SSIM fail)
 *     --no-cli         Skip Native CLI === Wasm SHA-256 cross-target check
 *     --chrome <path>  Explicit Chrome/Chromium executable path
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DIST_WASM = join(REPO_ROOT, 'dist', 'bloodpdf.wasm');
const DIST_CLI = join(REPO_ROOT, 'dist', 'bloodpdf');
const FONTS_DIR = join(REPO_ROOT, 'web', 'fonts');
const SDK_URL = pathToFileURL(join(REPO_ROOT, 'sdk', 'js', 'index.mjs')).href;
const PRESETS_URL = pathToFileURL(join(REPO_ROOT, 'web', 'presets.js')).href;

const DEFAULT_QA_DIR =
  process.env.BLOODPDF_QA_DIR ||
  '/Users/ilyasakin/.gemini/antigravity-cli/brain/9423bd7b-0892-445e-b9a5-713c9d5ed4e3/scratch/bloodpdf-qa/html';

const DEFAULT_RICH_QA_DIR =
  process.env.BLOODPDF_RICH_QA_DIR ||
  '/Users/ilyasakin/.gemini/antigravity-cli/brain/9423bd7b-0892-445e-b9a5-713c9d5ed4e3/scratch/bloodpdf-rich-qa/html';

const FONT_SPECS = [
  { file: 'IBMPlexSans-Regular.ttf', family: 'IBM Plex Sans', weight: 400, style: 'normal' },
  { file: 'IBMPlexSans-Bold.ttf', family: 'IBM Plex Sans', weight: 700, style: 'normal' },
  { file: 'IBMPlexSans-Italic.ttf', family: 'IBM Plex Sans', weight: 400, style: 'italic' },
  { file: 'IBMPlexMono-Regular.ttf', family: 'IBM Plex Mono', weight: 400, style: 'normal' },
  { file: 'IBMPlexMono-Bold.ttf', family: 'IBM Plex Mono', weight: 700, style: 'normal' },
  {
    file: 'NotoSansArabic-Regular.ttf',
    family: 'Noto Sans Arabic',
    weight: 400,
    style: 'normal',
    monoFallbackRange: 'U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF',
  },
  {
    file: 'NotoSansArabic-Bold.ttf',
    family: 'Noto Sans Arabic',
    weight: 700,
    style: 'normal',
    monoFallbackRange: 'U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF',
  },
  {
    file: 'NotoSansHebrew-Regular.ttf',
    family: 'Noto Sans Hebrew',
    weight: 400,
    style: 'normal',
    monoFallbackRange: 'U+0590-05FF, U+FB1D-FB4F',
  },
  {
    file: 'NotoSansHebrew-Bold.ttf',
    family: 'Noto Sans Hebrew',
    weight: 700,
    style: 'normal',
    monoFallbackRange: 'U+0590-05FF, U+FB1D-FB4F',
  },
  {
    file: 'NotoSansDevanagari-Regular.ttf',
    family: 'Noto Sans Devanagari',
    weight: 400,
    style: 'normal',
    monoFallbackRange: 'U+0900-097F, U+A8E0-A8FF',
  },
  {
    file: 'NotoSansThai-Regular.ttf',
    family: 'Noto Sans Thai',
    weight: 400,
    style: 'normal',
    monoFallbackRange: 'U+0E00-0E7F',
  },
  {
    file: 'NotoSansGeorgian-Regular.ttf',
    family: 'Noto Sans Georgian',
    weight: 400,
    style: 'normal',
    monoFallbackRange: 'U+10A0-10FF, U+1C90-1CBF, U+2D00-2D2F',
  },
  {
    file: 'NotoSansArmenian-Regular.ttf',
    family: 'Noto Sans Armenian',
    weight: 400,
    style: 'normal',
    monoFallbackRange: 'U+0530-058F, U+FB13-FB17',
  },
  {
    file: 'NotoSansCJK-Subset.ttf',
    family: 'Noto Sans CJK Subset',
    weight: 400,
    style: 'normal',
    monoFallbackRange: 'U+3000-30FF, U+3130-318F, U+3400-4DBF, U+4E00-9FFF, U+AC00-D7AF, U+F900-FAFF, U+FF01-FF60',
  },
];

// Embedded 64x64 colorful gradient baseline JPEG (1,369 bytes, zero runtime deps)
const SAMPLE_JPEG_DATA_URI =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAQKADAAQAAAABAAAAQAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAQABAAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAQEBAQEBAgEBAgMCAgIDBAMDAwMEBgQEBAQEBgcGBgYGBgYHBwcHBwcHBwgICAgICAkJCQkJCwsLCwsLCwsLC//bAEMBAgICAwMDBQMDBQsIBggLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLC//dAAQABP/aAAwDAQACEQMRAD8A/mxsdE5Hy12dhonT5a6yx0T/AGa7Ow0Pp8tf6IZ/j99T8V4czPbU5Kx0T/ZrtLHROny11djofT5a7Ox0M/3a/Es/x++p++cOZn8KucnYaJ0G2uzsdE/2a6yx0M8fLXZ2GiHj5etfiWf4/fU/fOHMz+HU5Ox0Tp8tdnY6J0+WursdE77a7Ow0Tp8tfiWf4/fU/e+HMz21P//Q/G+w0XpxXZ2Oi+1dbY6GP7tdnYaH0+Wv7az/AB++p/KPDmZ7anJWOi8j5a7Ow0Xp8tdZY6J0+WuzsdE/2a/Es/x++p++cOZntqcnYaL/ALNdnY6JyPlrrLHQxx8tdnY6J/s1+JZ/j99T984czPbU5Kw0TgfLXZWOi+1ddYaJ0+XpXZWOh9Plr8Sz/H76n73w5mfw6n//0fi6w0Tp8tdnY6J/s11tjovT5a7Kx0TgfLX9SZ/mG+p/BvDmZ7anJ2Ghngba7Kw0T/ZrrbHRf9muzsNF6fLX4ln+Yb6n75w5meyuclY6J/s12dhoZ4+WutsdF6fLXZ2Oi+1fiWf4/fU/fOHMz21OSsNE6fLXZWGidPlrrrDRenFdlY6J0+XvX4ln+Yb6n73w5me2p//SzrHRM/w12dhog4+XpXV2OidPlrs7HRP9mv2/P8fvqf5k8OZntqcnYaH0+WuzsdE/2a6yw0Tp8tdlY6J0+WvxLP8AH76n75w5mfw6nKWOhjj5a7Kw0Tp8tdZY6J/s12dhonI+WvxLP8fvqfvfDmZ7anJ2Oif7NdnY6J0+WursdE4Hy12djon+zX4ln+P31P3zhzM9tT//2Q==';

// ============================================================================
// Pure-Node PNG Codec (Zero External Dependencies)
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = data.length;
  const out = new Uint8Array(12 + len);
  const view = new DataView(out.buffer);
  view.setUint32(0, len, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + len, crc32(out.subarray(4, 8 + len)), false);
  return out;
}

function encodePngRgb(width, height, rgb) {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = width * 3;
  const raw = new Uint8Array((1 + stride) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0; // filter None
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (1 + stride) + 1);
  }
  const chunks = [
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw, { level: 1 })),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode an 8-bit non-interlaced PNG into `{ width, height, rgb: Uint8Array }`.
 * Composites alpha over white `(255, 255, 255)` if RGBA / GrayAlpha.
 */
function decodePng(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (
    bytes.length < 33 ||
    bytes[0] !== 137 ||
    bytes[1] !== 80 ||
    bytes[2] !== 78 ||
    bytes[3] !== 71
  ) {
    throw new Error('Invalid PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  const idats = [];

  let off = 8;
  while (off + 8 <= bytes.length) {
    const len = view.getUint32(off, false);
    const type = String.fromCharCode(
      bytes[off + 4],
      bytes[off + 5],
      bytes[off + 6],
      bytes[off + 7]
    );
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (type === 'IHDR') {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idats.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }

  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth} interlace=${interlace}`);
  }

  let channels = 3;
  if (colorType === 0) channels = 1;
  else if (colorType === 2) channels = 3;
  else if (colorType === 3) channels = 1;
  else if (colorType === 4) channels = 2;
  else if (colorType === 6) channels = 4;
  else throw new Error(`Unsupported PNG colorType=${colorType}`);

  const totalIdat = idats.reduce((s, c) => s + c.length, 0);
  const comp = new Uint8Array(totalIdat);
  let p = 0;
  for (const c of idats) {
    comp.set(c, p);
    p += c.length;
  }
  const raw = inflateSync(comp);
  const bpp = channels;
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + stride)];
    const srcOff = y * (1 + stride) + 1;
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;

    for (let i = 0; i < stride; i++) {
      const x = raw[srcOff + i];
      const a = i >= bpp ? recon[dstOff + i - bpp] : 0;
      const b = y > 0 ? recon[prevOff + i] : 0;
      const c = y > 0 && i >= bpp ? recon[prevOff + i - bpp] : 0;
      let val;
      if (filter === 0) val = x;
      else if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unknown PNG filter ${filter}`);
      recon[dstOff + i] = val;
    }
  }

  if (colorType === 2) {
    return { width, height, rgb: recon };
  }

  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const o = i * 3;
    if (colorType === 0) {
      const g = recon[i];
      rgb[o] = g;
      rgb[o + 1] = g;
      rgb[o + 2] = g;
    } else if (colorType === 3 && palette) {
      const idx = recon[i] * 3;
      rgb[o] = palette[idx];
      rgb[o + 1] = palette[idx + 1];
      rgb[o + 2] = palette[idx + 2];
    } else if (colorType === 4) {
      const g = recon[i * 2];
      const a = recon[i * 2 + 1] / 255;
      const v = Math.round(g * a + 255 * (1 - a));
      rgb[o] = v;
      rgb[o + 1] = v;
      rgb[o + 2] = v;
    } else if (colorType === 6) {
      const s = i * 4;
      const a = recon[s + 3] / 255;
      rgb[o] = Math.round(recon[s] * a + 255 * (1 - a));
      rgb[o + 1] = Math.round(recon[s + 1] * a + 255 * (1 - a));
      rgb[o + 2] = Math.round(recon[s + 2] * a + 255 * (1 - a));
    }
  }
  return { width, height, rgb };
}

function buildAlphaPngDataUri(width = 64, height = 64) {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  const cx = width / 2;
  const cy = height / 2;
  const maxR = Math.min(cx, cy) - 2;
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * stride + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= maxR) {
        const ring = dist > maxR * 0.6;
        raw[o] = ring ? 200 : 15;
        raw[o + 1] = ring ? 16 : 118;
        raw[o + 2] = ring ? 46 : 110;
        raw[o + 3] = ring ? 210 : 140;
      } else {
        raw[o] = 0;
        raw[o + 1] = 0;
        raw[o + 2] = 0;
        raw[o + 3] = 0; // fully transparent corners
      }
    }
  }
  const chunks = [
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return `data:image/png;base64,${Buffer.from(out).toString('base64')}`;
}

// ============================================================================
// Image Comparison Metrics (MAE, RMSE, Windowed SSIM, Diff%, Bounds) & Heatmap
// ============================================================================

function computeContentBounds(img) {
  const { width, height, rgb } = img;
  let minY = height;
  let maxY = -1;
  let minX = width;
  let maxX = -1;
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 3;
    for (let x = 0; x < width; x++) {
      const o = rowOff + x * 3;
      if (rgb[o] < 250 || rgb[o + 1] < 250 || rgb[o + 2] < 250) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
  }
  if (maxY < 0) return { top: -1, bottom: -1, left: -1, right: -1 };
  return { top: minY, bottom: maxY, left: minX, right: maxX };
}

function compareAndRenderDiff(chromeImg, bloodImg) {
  const w = Math.max(chromeImg.width, bloodImg.width);
  const h = Math.max(chromeImg.height, bloodImg.height);
  const totalPixels = w * h;

  const lumA = new Float32Array(totalPixels);
  const lumB = new Float32Array(totalPixels);

  let sumAbs = 0;
  let sumSq = 0;
  let diff24 = 0;
  let diff8 = 0;
  let diffAny = 0;
  let maxChannelDiff = 0;

  // Build 3-panel canvas: header(24px) + [Chrome | 4px | bloodpdf | 4px | DiffHeatmap]
  const headerH = 24;
  const gap = 4;
  const outW = w * 3 + gap * 2;
  const outH = headerH + h;
  const outRgb = new Uint8Array(outW * outH * 3);

  // Fill header bar with color-coded bands: Blue (Chrome) | Crimson (bloodpdf) | Amber (Diff)
  for (let y = 0; y < headerH; y++) {
    const rowBase = y * outW * 3;
    for (let x = 0; x < outW; x++) {
      const o = rowBase + x * 3;
      if (x < w) {
        outRgb[o] = 29;
        outRgb[o + 1] = 78;
        outRgb[o + 2] = 216;
      } else if (x < w + gap) {
        outRgb[o] = 15;
        outRgb[o + 1] = 23;
        outRgb[o + 2] = 42;
      } else if (x < w * 2 + gap) {
        outRgb[o] = 190;
        outRgb[o + 1] = 18;
        outRgb[o + 2] = 60;
      } else if (x < w * 2 + gap * 2) {
        outRgb[o] = 15;
        outRgb[o + 1] = 23;
        outRgb[o + 2] = 42;
      } else {
        outRgb[o] = 217;
        outRgb[o + 1] = 119;
        outRgb[o + 2] = 6;
      }
    }
  }

  for (let y = 0; y < h; y++) {
    const outRow = (headerH + y) * outW * 3;
    const inChromeY = y < chromeImg.height;
    const inBloodY = y < bloodImg.height;
    const cRow = y * chromeImg.width * 3;
    const bRow = y * bloodImg.width * 3;

    // Draw dark vertical dividers
    for (let g = 0; g < gap; g++) {
      const d1 = outRow + (w + g) * 3;
      outRgb[d1] = 30;
      outRgb[d1 + 1] = 41;
      outRgb[d1 + 2] = 59;
      const d2 = outRow + (w * 2 + gap + g) * 3;
      outRgb[d2] = 30;
      outRgb[d2 + 1] = 41;
      outRgb[d2 + 2] = 59;
    }

    for (let x = 0; x < w; x++) {
      let r1 = 255, g1 = 255, b1 = 255;
      if (inChromeY && x < chromeImg.width) {
        const co = cRow + x * 3;
        r1 = chromeImg.rgb[co];
        g1 = chromeImg.rgb[co + 1];
        b1 = chromeImg.rgb[co + 2];
      }

      let r2 = 255, g2 = 255, b2 = 255;
      if (inBloodY && x < bloodImg.width) {
        const bo = bRow + x * 3;
        r2 = bloodImg.rgb[bo];
        g2 = bloodImg.rgb[bo + 1];
        b2 = bloodImg.rgb[bo + 2];
      }

      const dr = Math.abs(r1 - r2);
      const dg = Math.abs(g1 - g2);
      const db = Math.abs(b1 - b2);
      const dSum = dr + dg + db;
      const dMax = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);

      sumAbs += dSum;
      sumSq += dr * dr + dg * dg + db * db;
      if (dSum > 24) diff24++;
      if (dSum > 8) diff8++;
      if (dSum > 0) diffAny++;
      if (dMax > maxChannelDiff) maxChannelDiff = dMax;

      const l1 = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
      const l2 = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
      const idx = y * w + x;
      lumA[idx] = l1;
      lumB[idx] = l2;

      // Panel 1: Chrome
      const p1 = outRow + x * 3;
      outRgb[p1] = r1;
      outRgb[p1 + 1] = g1;
      outRgb[p1 + 2] = b1;

      // Panel 2: bloodpdf
      const p2 = outRow + (w + gap + x) * 3;
      outRgb[p2] = r2;
      outRgb[p2 + 1] = g2;
      outRgb[p2 + 2] = b2;

      // Panel 3: Amplified directional diff heatmap
      //   - Matching pixels: faint desaturated Chrome ghost (easy spatial context)
      //   - Subtle diff (8 < dSum <= 24): bright yellow
      //   - Chrome-only ink (l1 < l2 - 8): vivid blue/cyan
      //   - bloodpdf-only ink (l2 < l1 - 8): vivid crimson/red
      //   - Color/hue shift (|l1 - l2| <= 8, dSum > 24): vivid magenta
      const p3 = outRow + (w * 2 + gap * 2 + x) * 3;
      if (dSum <= 8) {
        const ghost = Math.round(244 + 0.06 * (l1 - 255));
        outRgb[p3] = ghost;
        outRgb[p3 + 1] = ghost;
        outRgb[p3 + 2] = ghost;
      } else if (dSum <= 24) {
        outRgb[p3] = 250;
        outRgb[p3 + 1] = 204;
        outRgb[p3 + 2] = 21;
      } else if (l1 < l2 - 8) {
        // Chrome has darker ink here (missing or shifted in bloodpdf) -> Blue
        const mag = Math.min(1, dSum / 180);
        outRgb[p3] = Math.round(140 * (1 - mag));
        outRgb[p3 + 1] = Math.round(190 * (1 - mag) + 70 * mag);
        outRgb[p3 + 2] = 255;
      } else if (l2 < l1 - 8) {
        // bloodpdf has darker ink here (extra or shifted vs Chrome) -> Red
        const mag = Math.min(1, dSum / 180);
        outRgb[p3] = 240;
        outRgb[p3 + 1] = Math.round(140 * (1 - mag));
        outRgb[p3 + 2] = Math.round(140 * (1 - mag) + 30 * mag);
      } else {
        // Hue mismatch -> Magenta
        outRgb[p3] = 217;
        outRgb[p3 + 1] = 70;
        outRgb[p3 + 2] = 239;
      }
    }
  }

  // Windowed 8x8 SSIM on luminance
  const C1 = (0.01 * 255) ** 2; // 6.5025
  const C2 = (0.03 * 255) ** 2; // 58.5225
  const win = 8;
  const bxCount = Math.floor(w / win);
  const byCount = Math.floor(h / win);
  let ssimSum = 0;
  let blocks = 0;
  for (let by = 0; by < byCount; by++) {
    const y0 = by * win;
    for (let bx = 0; bx < bxCount; bx++) {
      const x0 = bx * win;
      let sumA = 0;
      let sumB = 0;
      let sumA2 = 0;
      let sumB2 = 0;
      let sumAB = 0;
      for (let dy = 0; dy < win; dy++) {
        const row = (y0 + dy) * w + x0;
        for (let dx = 0; dx < win; dx++) {
          const a = lumA[row + dx];
          const b = lumB[row + dx];
          sumA += a;
          sumB += b;
          sumA2 += a * a;
          sumB2 += b * b;
          sumAB += a * b;
        }
      }
      const n = win * win;
      const muA = sumA / n;
      const muB = sumB / n;
      const varA = Math.max(0, sumA2 / n - muA * muA);
      const varB = Math.max(0, sumB2 / n - muB * muB);
      const covAB = sumAB / n - muA * muB;
      const ssim =
        ((2 * muA * muB + C1) * (2 * covAB + C2)) /
        ((muA * muA + muB * muB + C1) * (varA + varB + C2));
      ssimSum += ssim;
      blocks++;
    }
  }

  const mae = sumAbs / (totalPixels * 3);
  const rmse = Math.sqrt(sumSq / (totalPixels * 3));
  const ssim = blocks > 0 ? ssimSum / blocks : 1;
  const diffPct24 = (diff24 / totalPixels) * 100;
  const diffPct8 = (diff8 / totalPixels) * 100;

  const chromeBounds = computeContentBounds(chromeImg);
  const bloodBounds = computeContentBounds(bloodImg);

  return {
    metrics: {
      width: w,
      height: h,
      chromeDims: [chromeImg.width, chromeImg.height],
      bloodDims: [bloodImg.width, bloodImg.height],
      dimMismatch: chromeImg.width !== bloodImg.width || chromeImg.height !== bloodImg.height,
      mae: Number(mae.toFixed(4)),
      rmse: Number(rmse.toFixed(4)),
      ssim: Number(ssim.toFixed(5)),
      diffPct24: Number(diffPct24.toFixed(3)),
      diffPct8: Number(diffPct8.toFixed(3)),
      diffPx24: diff24,
      diffPx8: diff8,
      diffPxAny: diffAny,
      maxChannelDiff,
      chromeBounds,
      bloodBounds,
      topDeltaPx: chromeBounds.top >= 0 && bloodBounds.top >= 0 ? bloodBounds.top - chromeBounds.top : null,
      bottomDeltaPx:
        chromeBounds.bottom >= 0 && bloodBounds.bottom >= 0
          ? bloodBounds.bottom - chromeBounds.bottom
          : null,
    },
    sideBySidePng: encodePngRgb(outW, outH, outRgb),
  };
}

// ============================================================================
// Headless Chrome CDP Driver (Pure Node.js Built-in WebSocket)
// ============================================================================

function findChromeBinary(explicitPath) {
  if (explicitPath) {
    if (!existsSync(explicitPath)) throw new Error(`Chrome binary not found: ${explicitPath}`);
    return explicitPath;
  }
  const candidates = [
    process.env.CHROME_BIN,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    'Could not find Chrome/Chromium binary. Pass --chrome <path> or set CHROME_BIN.'
  );
}

class ChromeCdpSession {
  constructor(chromePath, userDataDir) {
    this.chromePath = chromePath;
    this.userDataDir = userDataDir;
    this.proc = null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Map();
  }

  async launch() {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--allow-file-access-from-files',
      '--remote-debugging-port=0',
      `--user-data-dir=${this.userDataDir}`,
      'about:blank',
    ];

    this.proc = spawn(this.chromePath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    const browserWsUrl = await new Promise((resolveUrl, rejectUrl) => {
      let stderrBuf = '';
      const timer = setTimeout(() => {
        rejectUrl(new Error(`Timed out waiting for Chrome DevTools WS URL. stderr:\n${stderrBuf}`));
      }, 20_000);

      this.proc.on('exit', (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`Chrome exited early with code ${code}. stderr:\n${stderrBuf}`));
      });

      this.proc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[1]);
        }
      });
    });

    // Discover the initial page target via HTTP JSON endpoint
    const u = new URL(browserWsUrl);
    const listUrl = `http://${u.host}/json/list`;
    let pageWsUrl = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await fetch(listUrl);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) {
        pageWsUrl = page.webSocketDebuggerUrl;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWsUrl) {
      throw new Error('Failed to discover Chrome page target');
    }

    await new Promise((resolveOpen, rejectOpen) => {
      this.ws = new WebSocket(pageWsUrl);
      this.ws.addEventListener('open', () => resolveOpen());
      this.ws.addEventListener('error', (err) => rejectOpen(new Error(`CDP WS error: ${err.message || err}`)));
      this.ws.addEventListener('message', (evt) => {
        const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : evt.data.toString('utf8'));
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(`CDP ${p.method} error: ${msg.error.message}`));
            else p.resolve(msg.result);
          }
        } else if (msg.method) {
          const waiters = this.eventWaiters.get(msg.method);
          if (waiters && waiters.length > 0) {
            this.eventWaiters.delete(msg.method);
            for (const fn of waiters) fn(msg.params);
          }
        }
      });
    });

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Emulation.setEmulatedMedia', { media: 'print' });
  }

  send(method, params = {}, timeoutMs = 45_000) {
    const id = this.nextId++;
    return new Promise((resolveRes, rejectRes) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRes(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          resolveRes(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectRes(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 30_000) {
    return new Promise((resolveEvt, rejectEvt) => {
      const timer = setTimeout(() => {
        rejectEvt(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const list = this.eventWaiters.get(method) || [];
      list.push((params) => {
        clearTimeout(timer);
        resolveEvt(params);
      });
      this.eventWaiters.set(method, list);
    });
  }

  async renderHtmlToPdf(htmlFilePath, opts = {}) {
    const loadPromise = this.waitForEvent('Page.loadEventFired', 30_000);
    await this.send('Page.navigate', { url: pathToFileURL(htmlFilePath).href });
    await loadPromise;

    // Ensure all @font-face data-URI fonts and images are decoded before printing,
    // and inspect @page CSSOM rules so CDP margins don't shrink Blink's @media viewport.
    const pageInfo = await this.send('Runtime.evaluate', {
      expression: `(async () => {
        await document.fonts.ready;
        const imgs = Array.from(document.images);
        await Promise.all(imgs.map(img => img.complete ? Promise.resolve() : img.decode().catch(() => {})));
        const cssPageMargins = { top: false, right: false, bottom: false, left: false };
        const checkRules = (rules) => {
          for (const r of rules || []) {
            if (r.type === CSSRule.PAGE_RULE) {
              const sel = (r.selectorText || '').trim().toLowerCase();
              if (sel === '' || sel === '@page') {
                const s = r.style;
                if (s) {
                  if (s.margin || s.marginTop) cssPageMargins.top = true;
                  if (s.margin || s.marginRight) cssPageMargins.right = true;
                  if (s.margin || s.marginBottom) cssPageMargins.bottom = true;
                  if (s.margin || s.marginLeft) cssPageMargins.left = true;
                }
              }
            } else if (r.cssRules) {
              checkRules(r.cssRules);
            }
          }
        };
        for (const sheet of Array.from(document.styleSheets)) {
          try { checkRules(sheet.cssRules); } catch {}
        }
        return { fonts: document.fonts.size, cssPageMargins };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

    // When @page defines margins with preferCSSPageSize: true, pass 0 for CDP
    // margins so Chromium does not subtract 20mm before evaluating @media (max-width: ...).
    // Preserve the 10mm fallback for any side not defined in @page.
    const cssPageMargins = pageInfo?.result?.value?.cssPageMargins || {};
    const fallbackMargin = 0.3937; // 10mm fallback if no @page margin

    const printParams = {
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: false,
      paperWidth: opts.paperWidth ?? 8.2677165, // A4 210mm
      paperHeight: opts.paperHeight ?? 11.6929134, // A4 297mm
      landscape: Boolean(opts.landscape),
      marginTop: opts.marginTop ?? (cssPageMargins.top ? 0 : fallbackMargin),
      marginBottom: opts.marginBottom ?? (cssPageMargins.bottom ? 0 : fallbackMargin),
      marginLeft: opts.marginLeft ?? (cssPageMargins.left ? 0 : fallbackMargin),
      marginRight: opts.marginRight ?? (cssPageMargins.right ? 0 : fallbackMargin),
      scale: 1,
    };

    const result = await this.send('Page.printToPDF', printParams, 60_000);
    return new Uint8Array(Buffer.from(result.data, 'base64'));
  }

  async close() {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.close();
      }
    } catch {}
    if (this.proc && !this.proc.killed) {
      this.proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      if (!this.proc.killed) this.proc.kill('SIGKILL');
    }
  }
}

// ============================================================================
// PDF Utilities (Page Count & pdftoppm Rasterization)
// ============================================================================

const latin1 = new TextDecoder('latin1');

const BUNDLED_BASEFONT_RE =
  /^(?:[A-Z]{6}\+)?(?:IBMPlex(?:Sans|Mono)|NotoSans(?:Arabic|Hebrew|Devanagari|Thai|Georgian|Armenian|CJK))/i;

function extractChromeOsFallbackFonts(pdfBytes) {
  const txt = latin1.decode(pdfBytes);
  const matches = txt.match(/\/BaseFont\s*\/[^\s/\[\]<>()]+/g) || [];
  const unique = [...new Set(matches.map((m) => m.replace(/^\/BaseFont\s*\//, '')))];
  return unique.filter((name) => !BUNDLED_BASEFONT_RE.test(name));
}

function countPdfPages(pdfBytes) {
  const txt = latin1.decode(pdfBytes);
  // Look for /Type /Pages ... /Count N (take maximum /Count across Pages tree)
  const re = /\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g;
  let maxCount = 0;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const c = Number(m[1]);
    if (c > maxCount) maxCount = c;
  }
  if (maxCount > 0) return maxCount;
  // Fallback: count /Type /Page (not /Pages)
  const leafRe = /\/Type\s*\/Page\b(?!s)/g;
  let leaves = 0;
  while (leafRe.exec(txt) !== null) leaves++;
  return leaves;
}

function collectPopplerWarnings(stderrText) {
  if (!stderrText) return [];
  return stderrText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function rasterizePages(pdfPath, outPrefix, dpi, pageNumbers = null) {
  const warnings = [];
  if (pageNumbers === null) {
    const r = spawnSync('pdftoppm', ['-png', '-r', String(dpi), pdfPath, outPrefix], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    warnings.push(...collectPopplerWarnings(r.stderr));
    if (r.status !== 0) {
      throw new Error(`pdftoppm failed on ${pdfPath}: ${r.stderr}`);
    }
    const dir = dirname(outPrefix);
    const base = outPrefix.slice(dir.length + 1);
    const files = readdirSync(dir)
      .filter((f) => f.startsWith(`${base}-`) && f.endsWith('.png'))
      .sort((a, b) => {
        const na = Number(a.slice(base.length + 1, -4));
        const nb = Number(b.slice(base.length + 1, -4));
        return na - nb;
      });
    return {
      pages: files.map((f, idx) => ({
        page: idx + 1,
        path: join(dir, f),
      })),
      warnings,
    };
  }

  // Selective page rasterization (fast path for stress50)
  const out = [];
  for (const p of pageNumbers) {
    const pPrefix = `${outPrefix}-sel-${p}`;
    const r = spawnSync(
      'pdftoppm',
      ['-png', '-r', String(dpi), '-f', String(p), '-l', String(p), pdfPath, pPrefix],
      { encoding: 'utf8', timeout: 30_000 }
    );
    warnings.push(...collectPopplerWarnings(r.stderr).map((w) => `p${p}: ${w}`));
    if (r.status !== 0) {
      throw new Error(`pdftoppm failed on ${pdfPath} page ${p}: ${r.stderr}`);
    }
    const dir = dirname(pPrefix);
    const base = pPrefix.slice(dir.length + 1);
    const match = readdirSync(dir).find((f) => f.startsWith(`${base}-`) && f.endsWith('.png'));
    if (!match) {
      throw new Error(`pdftoppm produced no output for ${pdfPath} page ${p}`);
    }
    out.push({ page: p, path: join(dir, match) });
  }
  return { pages: out, warnings };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// ============================================================================
// Exact Font Injection for Chrome (@font-face Base64 TTF)
// ============================================================================

function loadBundledFonts() {
  const fonts = FONT_SPECS.map((spec) => {
    const fullPath = join(FONTS_DIR, spec.file);
    const data = new Uint8Array(readFileSync(fullPath));
    return {
      ...spec,
      path: fullPath,
      data,
      base64: Buffer.from(data).toString('base64'),
    };
  });

  const cssRules = fonts
    .flatMap((f) => {
      const rules = [
        `@font-face {
  font-family: "${f.family}";
  src: url("data:font/ttf;base64,${f.base64}") format("truetype");
  font-weight: ${f.weight};
  font-style: ${f.style};
  font-display: block;
}`,
      ];
      if (f.monoFallbackRange) {
        rules.push(`@font-face {
  font-family: "IBM Plex Mono";
  src: url("data:font/ttf;base64,${f.base64}") format("truetype");
  font-weight: ${f.weight};
  font-style: ${f.style};
  unicode-range: ${f.monoFallbackRange};
  font-display: block;
}`);
      }
      return rules;
    })
    .join('\n');

  const uaLayer = `@layer _bloodpdf_parity_ua {
  :where(html, body, button, input, select, textarea) { font-family: "IBM Plex Sans", sans-serif; }
  :where(code, pre, kbd, samp, tt) { font-family: "IBM Plex Mono", monospace; }
}`;
  const styleTag = `<style data-chrome-parity-fonts="true">\n${cssRules}\n${uaLayer}\n</style>`;
  return { fonts, styleTag };
}

function injectFontStyleForChrome(html, fontStyleTag) {
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${fontStyleTag}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${fontStyleTag}</head>`);
  }
  return `<!doctype html><html><head>${fontStyleTag}</head><body>${html}</body></html>`;
}

// ============================================================================
// Group 3: 3 Rich QA Reports (External Fixtures + Self-Contained Fallbacks)
// ============================================================================

function buildGradientPngDataUri(width = 128, height = 128, rgbA = [15, 23, 42], rgbB = [190, 18, 60]) {
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const ty = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const tx = x / Math.max(1, width - 1);
      const t = 0.5 * (tx + ty);
      const o = (y * width + x) * 3;
      rgb[o] = Math.round(rgbA[0] + (rgbB[0] - rgbA[0]) * t);
      rgb[o + 1] = Math.round(rgbA[1] + (rgbB[1] - rgbA[1]) * t);
      rgb[o + 2] = Math.round(rgbA[2] + (rgbB[2] - rgbA[2]) * t);
    }
  }
  return `data:image/png;base64,${Buffer.from(encodePngRgb(width, height, rgb)).toString('base64')}`;
}

function buildRichQaFallbacks() {
  const alphaSeal = buildAlphaPngDataUri(72, 72);
  const iconPng = buildGradientPngDataUri(128, 128, [9, 9, 12], [190, 18, 60]);
  const jpegUri = SAMPLE_JPEG_DATA_URI;

  const reportARows = [];
  for (let i = 1; i <= 24; i++) {
    const num = String(i).padStart(2, '0');
    const kb = (15 + i * 3).toFixed(1);
    const ms = (0.15 + ((i - 1) % 7) * 0.08).toFixed(2);
    reportARows.push(`      <tr>
        <td><strong>Bileşen #${num}</strong></td>
        <td>Modül Doğrulama Satırı — Türkçe Şğüİöç</td>
        <td>Onaylandı</td>
        <td class="num">${kb} KB</td>
        <td class="num">${ms} ms</td>
      </tr>`);
  }

  const reportAHtml = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<title>2026 Yıllık Mühendislik ve Mimari Raporu</title>
<style>
  @page {
    size: A4;
    margin: 18mm 14mm 18mm 14mm;
    @top-left { content: "2026 YILLIK MÜHENDİSLİK RAPORU"; font-family: "IBM Plex Sans"; font-size: 7.5pt; color: #64748b; }
    @top-right { content: "GİZLİ DEĞİL • SÜRÜM 1.0"; font-family: "IBM Plex Mono"; font-size: 7.5pt; color: #be123c; }
    @bottom-left { content: "Pure-Blood Ekosistemi • caps: []"; font-family: "IBM Plex Sans"; font-size: 7.5pt; color: #64748b; }
    @bottom-right { content: "Sayfa " counter(page) " / " counter(pages); font-family: "IBM Plex Sans"; font-size: 7.5pt; color: #475569; }
  }
  @page :first {
    margin-top: 12mm;
    @top-left { content: ""; }
    @top-right { content: ""; }
  }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.45; color: #0f172a; margin: 0; }
  .hero-wrap { position: relative; border-radius: 10px; overflow: hidden; margin-bottom: 14px; border: 1px solid #1e293b; }
  .hero-img { display: block; width: 100%; height: 185px; object-fit: cover; }
  .hero-cap { background: linear-gradient(90deg, #09090c, #4c0519); color: #ffffff; padding: 10px 14px; display: flex; justify-content: space-between; align-items: center; }
  .hero-cap h1 { margin: 0; font-size: 14pt; }
  .hero-cap .meta { font-family: "IBM Plex Mono", monospace; font-size: 7.5pt; color: #fda4af; }
  .editorial { column-count: 2; column-gap: 18px; column-rule: 1px solid #cbd5e1; margin-bottom: 14px; text-align: justify; }
  .editorial p { margin: 0 0 8px 0; }
  .float-card { float: left; width: 112px; margin: 2px 12px 6px 0; padding: 6px; border: 1px solid #cbd5e1; border-radius: 6px; background: #f8fafc; text-align: center; }
  .float-card img { width: 72px; height: 72px; display: block; margin: 0 auto 4px auto; }
  .float-card span { font-size: 7pt; color: #475569; }
  .clearfix { clear: both; }
  .gallery { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 12px 0; }
  figure { margin: 0; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px; background: #ffffff; }
  figure img.cover { width: 100%; height: 96px; object-fit: cover; border-radius: 4px; display: block; }
  figure img.contain { width: 100%; height: 96px; object-fit: contain; background: #09090c; border-radius: 4px; display: block; }
  figcaption { font-size: 7.5pt; color: #475569; margin-top: 5px; }
  .widgets { display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 12px; margin: 12px 0; }
  .panel { border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px 12px; background: #f8fafc; }
  .panel h3 { margin: 0 0 6px 0; font-size: 9pt; color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px; }
  kbd { font-family: "IBM Plex Mono", monospace; font-size: 7.5pt; background: #e2e8f0; border: 1px solid #94a3b8; border-radius: 3px; padding: 1px 4px; }
  mark { background: #fef08a; padding: 0 2px; }
  dl { margin: 4px 0 0 0; }
  dt { font-weight: 700; font-size: 8.2pt; color: #0f172a; margin-top: 4px; }
  dd { margin: 0 0 2px 12px; font-size: 8pt; color: #334155; }
  details { border: 1px solid #cbd5e1; border-radius: 5px; padding: 6px 10px; background: #ffffff; margin: 10px 0; }
  summary { font-weight: 700; font-size: 8.5pt; color: #be123c; }
  table.complex { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 8pt; }
  table.complex caption { font-weight: 700; font-size: 9pt; text-align: left; margin-bottom: 5px; color: #0f172a; }
  table.complex th { background: #0f172a; color: #ffffff; padding: 5px 6px; border: 1px solid #0f172a; text-align: left; }
  table.complex td { padding: 4.5px 6px; border: 1px solid #cbd5e1; vertical-align: middle; }
  table.complex tr.grp td { background: #e2e8f0; font-weight: 700; break-after: avoid; }
  table.complex tfoot td { background: #0f172a; color: #ffffff; font-weight: 700; }
  .num { text-align: right; font-family: "IBM Plex Mono", monospace; }
  .svg-panel { border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; background: #ffffff; margin-top: 12px; break-inside: avoid; }
</style>
</head>
<body>
  <div class="hero-wrap">
    <img class="hero-img" src="${jpegUri}" alt="bloodpdf hero">
    <div class="hero-cap">
      <h1>2026 Yıllık Mühendislik ve Mimari Raporu</h1>
      <div class="meta">REV 2026.12 • 0 HOST IMPORTS</div>
    </div>
  </div>
  <div class="editorial">
    <p>Bu rapor <mark>saf Blood (caps: [])</mark> tabanlı üretim araçlarının gerçek dünya belgelerindeki görsel, tipografik ve güvenlik başarımını belgelemektedir. Geleneksel C++ tarayıcı motorları yerine sıfır <code>unsafe</code> ve deterministik PDF 1.7 çıktısı hedeflenir; kimyasal formüllerde H<sub>2</sub>O veya fizikte E = mc<sup>2</sup> gibi üst/alt simgeler ile <u>altı çizili</u> ve <s>üstü çizili</s> metinler desteklenir.</p>
    <p>Geliştiriciler <kbd>blood test</kbd> ve <kbd>./scripts/build.sh --release</kbd> komutlarıyla 1 MB altında hem yerel CLI hem de tarayıcı Wasm çıktısı alır. Türkçe karakterler (ğüşiöçĞÜŞİÖÇ), para birimleri (₺, €) ve OpenType GPOS/GSUB kerning kuralları Chromium Blink ile birebir hizalanmıştır.</p>
  </div>
  <div style="margin: 10px 0;">
    <div class="float-card">
      <img src="${alphaSeal}" alt="Alpha Seal">
      <span>RGBA Alpha PNG</span>
    </div>
    <p style="margin:0 0 6px 0;"><strong>Şeffaf Alfa PNG &amp; Metin Sarma (Float):</strong> Sol taraftaki mühür gerçek bir 32-bit RGBA PNG görüntüsüdür (<code>/SMask</code> alfa kanalı ile şeffaf köşeler ve yarı saydam cam halka). Paragraf metni <code>float: left</code> kutusunun etrafından doğal biçimde akar ve aşağıdaki temizleme bloğundan sonra tam genişliğe döner.</p>
    <p style="margin:0;">Ayrıca çoklu ortam galerisinde <code>object-fit: cover</code> ve <code>object-fit: contain</code> davranışları gerçek JPEG ve PNG varlıklarıyla yan yana doğrulanmaktadır.</p>
    <div class="clearfix"></div>
  </div>
  <div class="gallery">
    <figure>
      <img class="cover" src="${jpegUri}" alt="cover sample">
      <figcaption><strong>Şekil 1:</strong> JPEG (<code>/DCTDecode</code>) — <code>object-fit: cover</code> kırpması</figcaption>
    </figure>
    <figure>
      <img class="contain" src="${iconPng}" alt="contain sample">
      <figcaption><strong>Şekil 2:</strong> PNG ikon — <code>object-fit: contain</code> oran korumalı</figcaption>
    </figure>
  </div>
  <div class="widgets">
    <div class="panel">
      <h3>Form Kontrolleri &amp; Denetim Durumu</h3>
      <div style="margin-bottom:5px;"><input type="checkbox" checked> 0 Wasm Host Import Doğrulandı</div>
      <div style="margin-bottom:5px;"><input type="checkbox" checked> Chromium 159 1:1 Görsel Parity</div>
      <div style="margin-bottom:6px;"><input type="radio" checked> Üretim Profili &nbsp;&nbsp; <input type="radio"> Geliştirme</div>
      <div style="margin-bottom:5px;">Kapsam İlerlemesi (97%): <progress value="97" max="100" style="width:110px;"></progress></div>
      <div style="margin-bottom:5px;">SSIM Skoru (0.98): <meter value="0.98" min="0" max="1" style="width:110px;"></meter></div>
      <div>Dönem Seçimi: <select><option>2026 Q4 — Final</option></select></div>
    </div>
    <div class="panel">
      <h3>Mimari Sözlük (&lt;dl&gt;)</h3>
      <dl>
        <dt>caps: []</dt>
        <dd>Derleme zamanı kanıtlı sıfır ağ ve dosya sistemi erişimi.</dd>
        <dt>LayoutUnit (1/64 px)</dt>
        <dd>Blink TablesNG sabit noktalı hizalama standardı.</dd>
        <dt>GPOS / GSUB</dt>
        <dd>TrueType kerning ve ligatür genişlik tabloları.</dd>
      </dl>
    </div>
  </div>
  <details open>
    <summary>Açık Detay Bloğu (&lt;details open&gt;) — Güvenlik Özeti</summary>
    <p style="margin:5px 0 0 0;font-size:8pt;">Tüm HTML5/CSS3 ayrıştırma, PNG/JPEG çözümleme, SVG vektörleştirme ve PDF 1.7 sıkıştırma aşamaları <code>core/</code> altında tamamen izole çalışır.</p>
  </details>
  <table class="complex">
    <caption>Tablo 1: Alt Sistem Ölçümleri (colspan, rowspan, tekrarlayan thead &amp; tfoot)</caption>
    <thead>
      <tr>
        <th style="width:16%;">Modül</th>
        <th style="width:28%;">Alt Bileşen</th>
        <th style="width:20%;">Durum</th>
        <th class="num" style="width:18%;">Boyut</th>
        <th class="num" style="width:18%;">Gecikme</th>
      </tr>
    </thead>
    <tbody>
      <tr class="grp"><td colspan="5">Çekirdek İşleme Hattı (caps: [])</td></tr>
      <tr>
        <td rowspan="2"><strong>Parser &amp; CSS</strong></td>
        <td>HTML5 Tokenizer + Tree Builder</td>
        <td>Aktif • 299 Test</td>
        <td class="num">118 KB</td>
        <td class="num">0.42 ms</td>
      </tr>
      <tr>
        <td>CSS3 Cascade + @page + var()</td>
        <td>Aktif • Blink UA</td>
        <td class="num">142 KB</td>
        <td class="num">0.58 ms</td>
      </tr>
${reportARows.join('\n')}
    </tbody>
    <tfoot>
      <tr>
        <td colspan="3">TOPLAM DOĞRULANAN BİLEŞEN (26 SATIR)</td>
        <td class="num">940.2 KB</td>
        <td class="num">4.79 ms</td>
      </tr>
    </tfoot>
  </table>
  <div class="svg-panel">
    <strong style="font-size:8.8pt;">Vektör SVG Grafik (&lt;linearGradient&gt;, &lt;radialGradient&gt;, Bezier &amp; Arc)</strong>
    <svg width="480" height="105" viewBox="0 0 480 105" style="display:block;margin-top:6px;">
      <defs>
        <linearGradient id="gBar" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#0f172a"/>
          <stop offset="100%" stop-color="#e11d48"/>
        </linearGradient>
        <radialGradient id="gOrb" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#fda4af"/>
          <stop offset="100%" stop-color="#9f1239"/>
        </radialGradient>
      </defs>
      <rect x="10" y="14" width="210" height="22" rx="4" fill="url(#gBar)"/>
      <text x="18" y="29" font-size="9" fill="#ffffff" font-weight="bold">bloodpdf.wasm — 940 KB</text>
      <rect x="10" y="46" width="130" height="22" rx="4" fill="#334155"/>
      <text x="18" y="61" font-size="9" fill="#ffffff">Brotli — 283 KB</text>
      <circle cx="290" cy="48" r="32" fill="url(#gOrb)"/>
      <text x="290" y="52" text-anchor="middle" font-size="11" font-weight="bold" fill="#ffffff">97.7%</text>
      <path d="M 350 78 C 375 18, 415 18, 465 42" fill="none" stroke="#be123c" stroke-width="2.5"/>
      <circle cx="465" cy="42" r="4" fill="#0f172a"/>
      <text x="350" y="96" font-size="8" fill="#475569">Bezier + Radial + Linear Gradient</text>
    </svg>
  </div>
</body>
</html>`;

  const catalogCards = [
    ['bloodkit v1.2.0', '723x BASH', 'Sanal Bash & O(1) CoW VFS sandbox motoru, Node N-API ve zero-import Wasm.', '1.39 ms / 100 cmd'],
    ['bloodywasm', '100% W3C', 'Saf Blood WebAssembly 1.0 + WASI Preview 1 çalışma zamanı ve deterministik fuel.', '0 host imports'],
    ['bloodpdf v1.0', '0.977 SSIM', 'Chrome 159 1:1 HTML5/CSS3 → PDF 1.7 motoru, OpenType GPOS/GSUB ve SVG.', '940 KB Wasm'],
    ['blooddoom', 'DOOM 1:1', 'Chocolate Doom 1:1 WAD motoru, uzamsal DMX ses ve sıfır-unsafe yazılım tarama.', '557 KB Wasm'],
    ['bloodquake', 'TRUE 3D', 'Quake 1 BSP29/MDL 3D motoru, 80 WAV ses kanalı ve 120Hz fare interpolasyonu.', '633 KB Wasm'],
    ['bloodpsx', 'PS1 SILICON', '1:1 PlayStation 1 (R3000A, GTE, GPU, SPU Reverb, MDEC, CHD) emülatörü.', 'caps: [] • 0 unsafe'],
  ]
    .map(
      ([title, badge, desc, stat]) => `    <div class="card">
      <div class="card-img-wrap">
        <img src="${jpegUri}" alt="${title}">
        <span class="card-badge">${badge}</span>
      </div>
      <div class="card-body">
        <div class="card-top">
          <h2>${title}</h2>
          <span class="card-price">₺0 (MIT)</span>
        </div>
        <p class="card-desc">${desc}</p>
        <div class="card-foot">
          <span>${stat}</span>
          <span>MIT • Pure Blood</span>
        </div>
      </div>
    </div>`
    )
    .join('\n');

  const reportBHtml = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<title>Pure-Blood Ekosistem Kataloğu</title>
<style>
  @page {
    size: A4;
    margin: 14mm 14mm 16mm 14mm;
    @bottom-left { content: "ilyasakin.dev — Pure-Blood Açık Kaynak Kataloğu"; font-family: "IBM Plex Sans"; font-size: 7.5pt; color: #64748b; }
    @bottom-right { content: "Sayfa " counter(page) " / " counter(pages); font-family: "IBM Plex Sans"; font-size: 7.5pt; color: #475569; }
  }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; color: #0f172a; margin: 0; }
  .banner { background: linear-gradient(120deg, #09090c, #881337); color: #ffffff; border-radius: 10px; padding: 14px 18px; display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
  .banner-l { display: flex; gap: 12px; align-items: center; }
  .banner-l img { width: 44px; height: 44px; border-radius: 8px; }
  .banner h1 { margin: 0; font-size: 15pt; }
  .banner p { margin: 2px 0 0 0; font-size: 8pt; color: #fecdd3; }
  .catalog-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 14px; }
  .card { position: relative; border: 1px solid #cbd5e1; border-radius: 8px; overflow: hidden; background: #ffffff; box-shadow: 0 2px 5px rgba(15, 23, 42, 0.08); break-inside: avoid; }
  .card-img-wrap { position: relative; height: 102px; background: #09090c; }
  .card-img-wrap img { width: 100%; height: 102px; object-fit: cover; display: block; }
  .card-badge { position: absolute; top: 7px; right: 7px; background: #be123c; color: #ffffff; font-family: "IBM Plex Mono", monospace; font-size: 6.8pt; font-weight: 700; padding: 2px 6px; border-radius: 4px; }
  .card-body { padding: 9px 11px; }
  .card-top { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 4px; }
  .card-top h2 { margin: 0; font-size: 10.5pt; color: #0f172a; }
  .card-price { font-family: "IBM Plex Mono", monospace; font-size: 8pt; color: #15803d; font-weight: 700; }
  .card-desc { margin: 0 0 6px 0; font-size: 7.8pt; color: #334155; line-height: 1.38; }
  .card-foot { display: flex; justify-content: space-between; font-family: "IBM Plex Mono", monospace; font-size: 7.2pt; color: #64748b; border-top: 1px solid #f1f5f9; padding-top: 5px; }
  .summary-box { border: 1px solid #cbd5e1; border-left: 4px solid #be123c; border-radius: 6px; padding: 10px 12px; background: #f8fafc; font-size: 8pt; }
</style>
</head>
<body>
  <div class="banner">
    <div class="banner-l">
      <img src="${iconPng}" alt="icon">
      <div>
        <h1>Pure-Blood 2026 Ürün Kataloğu</h1>
        <p>6 Sıfır-Bağımlılık WebAssembly &amp; Native Proje • caps: [] • 0 unsafe</p>
      </div>
    </div>
    <div style="text-align:right;font-family:'IBM Plex Mono',monospace;font-size:8pt;">28.12.2026<br>İstanbul, TR</div>
  </div>
  <div class="catalog-grid">
${catalogCards}
  </div>
  <div class="summary-box">
    <strong>Katalog Notu:</strong> Yukarıdaki 6 ürün kartının her biri gerçek <code>JPEG</code> afiş görselleri, <code>position: absolute</code> rozetleri, <code>box-shadow</code>, <code>overflow: hidden</code> yuvarlatılmış köşeler ve 2 kolonlu CSS Grid düzeniyle üretilmiştir.
  </div>
</body>
</html>`;

  const reportCHtml = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<title>Klinik &amp; Sistem Telemetri Laboratuvar Raporu</title>
<style>
  @page {
    size: A4;
    margin: 15mm 14mm 16mm 14mm;
    @top-left { content: "LABORATUVAR TELEMETRİ RAPORU"; font-family: "IBM Plex Sans"; font-size: 7.5pt; color: #64748b; }
    @top-right { content: "PROTOKOL: LAB-2026-8841"; font-family: "IBM Plex Mono"; font-size: 7.5pt; color: #0f172a; }
    @bottom-right { content: "Sayfa " counter(page) " / " counter(pages); font-family: "IBM Plex Sans"; font-size: 7.5pt; color: #475569; }
  }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; color: #0f172a; margin: 0; }
  .header { display: flex; justify-content: space-between; align-items: center; padding-bottom: 10px; border-bottom: 2px solid #0f172a; margin-bottom: 12px; }
  .subject { display: flex; gap: 12px; align-items: center; }
  .avatar { width: 54px; height: 54px; border-radius: 50%; object-fit: cover; border: 2px solid #be123c; }
  .sc-label { font-variant: small-caps; font-size: 8.5pt; color: #64748b; letter-spacing: 0.4px; }
  .seal { width: 48px; height: 48px; }
  table.lab { width: 100%; border-collapse: collapse; margin-bottom: 12px; font-size: 8pt; table-layout: fixed; }
  table.lab th { background: #1e293b; color: #ffffff; padding: 5px 6px; text-align: left; border: 1px solid #1e293b; }
  table.lab td { padding: 5px 6px; border: 1px solid #cbd5e1; vertical-align: middle; }
  .ellipsis { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pill-ok { display: inline-block; background: #dcfce7; color: #166534; font-weight: 700; font-size: 7pt; padding: 1px 6px; border-radius: 10px; }
  .pill-hi { display: inline-block; background: #fee2e2; color: #991b1b; font-weight: 700; font-size: 7pt; padding: 1px 6px; border-radius: 10px; }
  .range-bar { position: relative; height: 8px; border-radius: 4px; background: linear-gradient(90deg, #3b82f6, #10b981, #ef4444); }
  .range-dot { position: absolute; top: -2px; width: 12px; height: 12px; border-radius: 50%; background: #0f172a; border: 2px solid #ffffff; }
  .wave-box { border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; background: #ffffff; margin-bottom: 12px; }
  pre { background: #0f172a; color: #e2e8f0; font-family: "IBM Plex Mono", monospace; font-size: 7.5pt; padding: 9px 11px; border-radius: 6px; white-space: pre-wrap; overflow-wrap: break-word; margin: 0 0 12px 0; }
  .signoff { break-inside: avoid; border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px 14px; background: #f8fafc; display: flex; justify-content: space-between; align-items: center; }
</style>
</head>
<body>
  <div class="header">
    <div class="subject">
      <img class="avatar" src="${jpegUri}" alt="avatar">
      <div>
        <div class="sc-label">Doğrulanmış Sistem Örneği</div>
        <strong style="font-size:12pt;">ARK-M3PRO-01 • İlyas Akın</strong><br>
        <span style="font-size:7.8pt;color:#475569;">Tarih: 28.12.2026 • Motor: bloodpdf v1.0.0 (Zero-Import Wasm)</span>
      </div>
    </div>
    <img class="seal" src="${alphaSeal}" alt="seal">
  </div>
  <table class="lab">
    <thead>
      <tr>
        <th style="width:28%;">Parametre (Ellipsis Testi)</th>
        <th style="width:14%;">Ölçüm</th>
        <th style="width:16%;">Referans</th>
        <th style="width:28%;">Görsel Aralık Barı</th>
        <th style="width:14%;">Durum</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td class="ellipsis">Ortalama Chrome 159 SSIM Benzerlik Skoru</td>
        <td style="font-family:'IBM Plex Mono',monospace;font-weight:700;">0.9772</td>
        <td>0.950 – 1.000</td>
        <td><div class="range-bar"><div class="range-dot" style="left:72%;"></div></div></td>
        <td><span class="pill-ok">NORMAL</span></td>
      </tr>
      <tr>
        <td class="ellipsis">Ortalama Piksel Mutlak Hatası (MAE / 255)</td>
        <td style="font-family:'IBM Plex Mono',monospace;font-weight:700;">0.98</td>
        <td>0.00 – 2.50</td>
        <td><div class="range-bar"><div class="range-dot" style="left:38%;"></div></div></td>
        <td><span class="pill-ok">OPTİMAL</span></td>
      </tr>
      <tr>
        <td class="ellipsis">Sıcak Wasm e-Fatura Oluşturma Gecikmesi (ms)</td>
        <td style="font-family:'IBM Plex Mono',monospace;font-weight:700;">4.79 ms</td>
        <td>&lt; 15.0 ms</td>
        <td><div class="range-bar"><div class="range-dot" style="left:28%;"></div></div></td>
        <td><span class="pill-ok">HIZLI</span></td>
      </tr>
      <tr>
        <td class="ellipsis">Çok Uzun Kırpılması Gereken Tek Satırlık Açıklama Metni Örneği 1234567890</td>
        <td style="font-family:'IBM Plex Mono',monospace;font-weight:700;">940 KB</td>
        <td>&lt; 1024 KB</td>
        <td><div class="range-bar"><div class="range-dot" style="left:82%;"></div></div></td>
        <td><span class="pill-hi">YAKIN</span></td>
      </tr>
    </tbody>
  </table>
  <div class="wave-box">
    <strong style="font-size:8.5pt;">Vektör SVG Dalga Formu &amp; Gecikme Profili (50 Örnek)</strong>
    <svg width="500" height="108" viewBox="0 0 500 108" style="display:block;margin-top:6px;">
      <rect x="30" y="8" width="460" height="78" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>
      <line x1="30" y1="28" x2="490" y2="28" stroke="#e2e8f0" stroke-width="1"/>
      <line x1="30" y1="48" x2="490" y2="48" stroke="#e2e8f0" stroke-width="1"/>
      <line x1="30" y1="68" x2="490" y2="68" stroke="#e2e8f0" stroke-width="1"/>
      <polygon points="30,86 60,64 100,58 140,61 180,44 220,52 260,36 300,48 340,26 380,41 420,34 460,29 490,32 490,86" fill="#fda4af" opacity="0.45"/>
      <polyline points="30,68 60,64 100,58 140,61 180,44 220,52 260,36 300,48 340,26 380,41 420,34 460,29 490,32" fill="none" stroke="#be123c" stroke-width="2"/>
      <text x="4" y="14" font-size="7" fill="#64748b">10ms</text>
      <text x="4" y="50" font-size="7" fill="#64748b">5ms</text>
      <text x="4" y="86" font-size="7" fill="#64748b">0ms</text>
      <text x="30" y="100" font-size="7.5" fill="#475569">t=0</text>
      <text x="250" y="100" font-size="7.5" fill="#475569">t=25</text>
      <text x="468" y="100" font-size="7.5" fill="#475569">t=50</text>
    </svg>
  </div>
  <pre>SHA-256 Audit Digest (pre-wrap + overflow-wrap):
cli_sha256  = e8b58e01aac072bdd5226523af2e1eee78de9cb5f941c8a07b2d4c1190fa12cd8810aa77bc99120044ff11223344556677889900aabbccddeeff
wasm_sha256 = e8b58e01aac072bdd5226523af2e1eee78de9cb5f941c8a07b2d4c1190fa12cd8810aa77bc99120044ff11223344556677889900aabbccddeeff
status      = VERIFIED_BIT_IDENTICAL (0 Wasm host imports)</pre>
  <div class="signoff">
    <div>
      <strong style="font-size:9pt;">Elektronik Onay &amp; Vektör İmza</strong><br>
      <span style="font-size:7.8pt;color:#475569;">Dr. / Baş Mühendis: İlyas Akın • 28.12.2026</span>
    </div>
    <svg width="140" height="44" viewBox="0 0 140 44">
      <path d="M 8 34 C 18 8, 28 8, 32 30 C 36 14, 48 12, 54 28 C 60 16, 72 22, 82 24 C 95 26, 112 14, 132 22" fill="none" stroke="#0f172a" stroke-width="2" stroke-linecap="round"/>
      <line x1="6" y1="39" x2="134" y2="39" stroke="#94a3b8" stroke-width="0.8"/>
    </svg>
  </div>
</body>
</html>`;

  return [
    {
      id: 'report-a-annual-all-elements',
      file: 'report-a-annual-all-elements.html',
      name: 'Annual All-Elements Engineering Report',
      fallbackHtml: reportAHtml,
    },
    {
      id: 'report-b-image-catalog',
      file: 'report-b-image-catalog.html',
      name: 'Pure-Blood 6-Card Image Catalog',
      fallbackHtml: reportBHtml,
    },
    {
      id: 'report-c-telemetry-lab',
      file: 'report-c-telemetry-lab.html',
      name: 'Clinical & System Telemetry Lab Report',
      fallbackHtml: reportCHtml,
    },
  ];
}

// ============================================================================
// Group 4: 10 Targeted CSS 1:1 Parity Micro-Tests
// ============================================================================

function buildMicroTests() {
  const alphaPngUri = buildAlphaPngDataUri(64, 64);

  return [
    // 1. Box Model & Margin Collapsing
    {
      id: 'micro-box-model',
      group: 'micro',
      name: 'Box Model & Margin Collapsing',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-box-model</title><style>
  @page { size: A4; margin: 14mm; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; color: #0f172a; margin: 0; }
  h2 { font-size: 11pt; margin: 0 0 8px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 3px; }
  .section { margin-bottom: 16px; }
  .box-content { box-sizing: content-box; width: 200px; padding: 14px; border: 4px solid #1d4ed8; background: #dbeafe; margin-bottom: 8px; }
  .box-border { box-sizing: border-box; width: 200px; padding: 14px; border: 4px solid #be123c; background: #ffe4e6; margin-bottom: 8px; }
  .collapse-wrap { background: #f1f5f9; border: 1px solid #94a3b8; }
  .sib-a { background: #bfdbfe; padding: 6px 10px; margin-bottom: 24px; }
  .sib-b { background: #fecdd3; padding: 6px 10px; margin-top: 16px; margin-bottom: 18px; }
  .empty-collapse { margin: 22px 0; }
  .sib-c { background: #bbf7d0; padding: 6px 10px; margin-top: 12px; }
  .pc-collapse { background: #fef3c7; }
  .pc-collapse > .child { margin-top: 20px; background: #fde68a; padding: 6px 10px; }
  .pc-nocollapse { background: #e0e7ff; border-top: 1px solid #6366f1; margin-top: 10px; }
  .pc-nocollapse > .child { margin-top: 20px; background: #c7d2fe; padding: 6px 10px; }
  .neg-base { background: #e2e8f0; padding: 10px 12px; }
  .neg-overlap { background: #0f172a; color: #ffffff; padding: 6px 10px; margin-top: -10px; margin-left: 24px; width: 260px; }
  .centered { box-sizing: border-box; width: 260px; margin: 14px auto; padding: 10px; background: #f8fafc; border: 2px solid #0f172a; text-align: center; }
</style></head><body>
  <div class="section">
    <h2>1. box-sizing: content-box vs border-box (width: 200px, pad: 14px, border: 4px)</h2>
    <div class="box-content">content-box (outer = 236px)</div>
    <div class="box-border">border-box (outer = 200px)</div>
  </div>
  <div class="section">
    <h2>2. Adjacent Sibling &amp; Empty Block Margin Collapsing</h2>
    <div class="collapse-wrap">
      <div class="sib-a">Sibling A (margin-bottom: 24px)</div>
      <div class="sib-b">Sibling B (margin-top: 16px → collapsed 24px; mb: 18px)</div>
      <div class="empty-collapse"></div>
      <div class="sib-c">Sibling C after empty div(margin: 22px 0) → collapsed 22px</div>
    </div>
  </div>
  <div class="section">
    <h2>3. Parent-Child Margin Collapsing (no border vs 1px top border)</h2>
    <div class="pc-collapse"><div class="child">Parent has no border/padding: margin-top: 20px collapses outside parent</div></div>
    <div class="pc-nocollapse"><div class="child">Parent has 1px top border: margin-top: 20px stays inside parent</div></div>
  </div>
  <div class="section">
    <h2>4. Negative Margins &amp; Auto Centering</h2>
    <div class="neg-base">Base block before negative margin block</div>
    <div class="neg-overlap">Negative margin-top: -10px, margin-left: 24px</div>
    <div class="centered">margin: 14px auto; width: 260px;</div>
  </div>
</body></html>`,
    },

    // 2. Typography Metrics
    {
      id: 'micro-typography',
      group: 'micro',
      name: 'Typography Metrics & Inline Spans',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-typography</title><style>
  @page { size: A4; margin: 14mm; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; color: #0f172a; margin: 0; }
  h2 { font-size: 10.5pt; margin: 0 0 6px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; }
  .sec { margin-bottom: 12px; }
  .strip { background: #f1f5f9; border-left: 3px solid #1d4ed8; padding: 2px 6px; margin-bottom: 4px; }
  .lh-normal { font-size: 12pt; line-height: normal; background: #eff6ff; margin-bottom: 5px; }
  .lh-14 { font-size: 12pt; line-height: 1.4; background: #fef2f2; margin-bottom: 5px; }
  .lh-20px { font-size: 12pt; line-height: 20px; background: #f0fdf4; margin-bottom: 5px; }
  .lh-18pt { font-size: 12pt; line-height: 18pt; background: #fefce8; margin-bottom: 5px; }
  .mono { font-family: "IBM Plex Mono", monospace; }
  .u { text-decoration: underline; }
  .lt { text-decoration: line-through; }
  .ol { text-decoration: overline; }
  .pill { background: #dbeafe; border: 1px solid #3b82f6; border-radius: 4px; padding: 2px 6px; color: #1e3a8a; font-size: 8.5pt; font-weight: 700; }
  .align-box { background: #f8fafc; border: 1px solid #cbd5e1; padding: 5px 8px; margin-bottom: 4px; font-size: 9.5pt; line-height: 1.45; }
</style></head><body>
  <div class="sec">
    <h2>1. Font Sizes (pt &amp; px) + Ascender / Descender / Baseline</h2>
    <div class="strip"><span style="font-size:8pt">8pt AgjyQ</span> | <span style="font-size:10pt">10pt AgjyQ</span> | <span style="font-size:12pt">12pt AgjyQ</span> | <span style="font-size:16pt">16pt AgjyQ</span> | <span style="font-size:24pt">24pt AgjyQ</span></div>
    <div class="strip"><span style="font-size:12px">12px AgjyQ</span> | <span style="font-size:16px">16px AgjyQ</span> | <span style="font-size:20px">20px AgjyQ</span> | <span style="font-size:24px">24px AgjyQ</span></div>
  </div>
  <div class="sec">
    <h2>2. Line-Height: normal vs 1.4 vs 20px vs 18pt (12pt font, 2 lines each)</h2>
    <div class="lh-normal">line-height: normal — The quick brown fox jumps over the lazy dog repeatedly to test multi-line normal line-box height and vertical baseline cadence in Blink.</div>
    <div class="lh-14">line-height: 1.4 — The quick brown fox jumps over the lazy dog repeatedly to test multi-line unitless 1.4 line-box height and vertical baseline cadence.</div>
    <div class="lh-20px">line-height: 20px — The quick brown fox jumps over the lazy dog repeatedly to test exact 20px fixed line-box height and baseline alignment.</div>
    <div class="lh-18pt">line-height: 18pt — The quick brown fox jumps over the lazy dog repeatedly to test exact 18pt fixed line-box height and baseline alignment.</div>
  </div>
  <div class="sec">
    <h2>3. Weights, Italic, Mono, Letter-Spacing &amp; Text-Decoration</h2>
    <p style="margin: 0 0 5px 0;">
      <span>Regular 400</span> · <strong>Bold 700</strong> · <em>Italic 400</em> ·
      <span class="mono">Mono Regular</span> · <span class="mono"><strong>Mono Bold</strong></span>
    </p>
    <p style="margin: 0 0 5px 0;">
      <span style="letter-spacing:-0.5px">Tight -0.5px</span> ·
      <span style="letter-spacing:0px">Normal 0px</span> ·
      <span style="letter-spacing:1.5px">Wide 1.5px</span> ·
      <span style="letter-spacing:0.12em">Track 0.12em</span>
    </p>
    <p style="margin: 0 0 5px 0; font-size: 11pt;">
      <span class="u">Underlined gypq text</span> · <span class="lt">Line-through text</span> · <span class="ol">Overlined text</span>
    </p>
  </div>
  <div class="sec">
    <h2>4. Inline Span Padding / Border / Radius &amp; Vertical-Align</h2>
    <p style="margin: 0 0 6px 0; line-height: 1.8;">
      Inline badges <span class="pill">STATUS: OK</span> and <span class="pill" style="background:#ffe4e6;border-color:#e11d48;color:#9f1239;">v1.0.0</span> flow cleanly with H<sub style="font-size:7pt">2</sub>O, E=mc<sup style="font-size:7pt">2</sup>,
      <span style="font-size:18pt">BIG</span><span style="vertical-align:top;font-size:8pt;background:#fef08a;">top</span><span style="vertical-align:middle;font-size:8pt;background:#bbf7d0;">mid</span><span style="vertical-align:baseline;font-size:8pt;background:#e0e7ff;">base</span>.
    </p>
  </div>
  <div class="sec">
    <h2>5. Text Alignment (left, center, right, justify)</h2>
    <div class="align-box" style="text-align:left">Left aligned text inside a bordered container for horizontal origin comparison.</div>
    <div class="align-box" style="text-align:center">Center aligned text inside a bordered container for midpoint comparison.</div>
    <div class="align-box" style="text-align:right">Right aligned text inside a bordered container for right-edge comparison.</div>
    <div class="align-box" style="text-align:justify">Justified multi-line paragraph verifying inter-word spacing expansion across full container width. Every line except the final trailing line must stretch flush to both left and right edges identically to Blink layout.</div>
  </div>
  <div class="sec">
    <h2>6. overflow-wrap: break-word (200+ char unbroken URL in 320px box)</h2>
    <div style="width:320px;border:1px solid #be123c;padding:8px;overflow-wrap:break-word;background:#fff1f2;font-size:9pt;line-height:1.4;">https://api.example.invalid/v2/webhooks/delivery/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6?sig=deadbeef</div>
  </div>
  <div class="sec">
    <h2>7. Soft Hyphen (&amp;shy; / U+00AD) — Unbroken, Narrow &amp; Multi-Break</h2>
    <div style="display:flex;gap:14px;align-items:flex-start;font-size:10pt;line-height:1.4;">
      <div style="border:1px solid #cbd5e1;padding:4px 8px;background:#f8fafc;">Unbroken: soft&shy;hyphen</div>
      <div style="width:48px;border:1px solid #be123c;padding:4px 6px;background:#fff1f2;">soft&shy;hyphen</div>
      <div style="width:72px;border:1px solid #1d4ed8;padding:4px 6px;background:#eff6ff;">su&shy;per&shy;ca&shy;li&shy;fra&shy;gi&shy;lis&shy;tic</div>
    </div>
  </div>
</body></html>`,
    },

    // 3. Raw Unstyled HTML5 UA Defaults
    {
      id: 'micro-ua-defaults',
      group: 'micro',
      name: 'Blink UA Stylesheet Defaults',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-ua-defaults</title><style>
  @page { size: A4; margin: 14mm; }
  body { font-family: "IBM Plex Sans", sans-serif; }
  pre, code { font-family: "IBM Plex Mono", monospace; }
</style></head><body>
  <h1>Heading Level 1 (h1)</h1>
  <h2>Heading Level 2 (h2)</h2>
  <h3>Heading Level 3 (h3)</h3>
  <h4>Heading Level 4 (h4)</h4>
  <h5>Heading Level 5 (h5)</h5>
  <h6>Heading Level 6 (h6)</h6>
  <p>First unstyled paragraph with <strong>strong bold</strong>, <em>italic emphasis</em>, <small>small text</small>, H<sub>2</sub>O, x<sup>2</sup>, and inline <code>code()</code>.</p>
  <p>Second unstyled paragraph measuring vertical margin collapsing between consecutive paragraphs.</p>
  <ul>
    <li>Unordered list item one</li>
    <li>Unordered list item two with nested sub-list
      <ul><li>Nested bullet A</li><li>Nested bullet B</li></ul>
    </li>
  </ul>
  <ol>
    <li>Ordered list item one</li>
    <li>Ordered list item two</li>
    <li>Ordered list item three</li>
  </ol>
  <blockquote>Default unstyled blockquote element measuring Blink 40px left/right and 1em top/bottom margins.</blockquote>
  <pre>function hello(name) {
  return "Hello, " + name;
}</pre>
  <hr>
  <p>Paragraph after horizontal rule &lt;hr&gt;.</p>
</body></html>`,
    },

    // 4. Flexbox
    {
      id: 'micro-flexbox',
      group: 'micro',
      name: 'Flexbox Layout & Intrinsic Sizing',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-flexbox</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9.5pt; color: #0f172a; margin: 0; }
  h2 { font-size: 10pt; margin: 0 0 6px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; }
  .sec { margin-bottom: 12px; }
  .row { display: flex; background: #f1f5f9; border: 1px solid #cbd5e1; padding: 6px; margin-bottom: 6px; }
  .item { background: #1d4ed8; color: #ffffff; padding: 6px 10px; border-radius: 4px; font-weight: 700; font-size: 8.5pt; }
  .alt { background: #be123c; }
  .alt2 { background: #0f766e; }
</style></head><body>
  <div class="sec">
    <h2>1. flex-grow (1 / 2 / 1) with gap: 10px</h2>
    <div class="row" style="gap:10px;">
      <div class="item" style="flex:1">flex: 1</div>
      <div class="item alt" style="flex:2">flex: 2</div>
      <div class="item alt2" style="flex:1">flex: 1</div>
    </div>
    <h2>2. flex-basis (80px / 30% / auto) &amp; flex-shrink</h2>
    <div class="row" style="gap:8px;">
      <div class="item" style="flex:0 0 80px">80px fixed</div>
      <div class="item alt" style="flex:0 0 30%">30% basis</div>
      <div class="item alt2" style="flex:1 1 auto">auto grow remaining</div>
    </div>
  </div>
  <div class="sec">
    <h2>3. justify-content: flex-start, center, flex-end, space-between, space-around, space-evenly</h2>
    <div class="row" style="justify-content:flex-start;gap:8px;"><div class="item">A</div><div class="item alt">B</div><div class="item alt2">C</div></div>
    <div class="row" style="justify-content:center;gap:8px;"><div class="item">A</div><div class="item alt">B</div><div class="item alt2">C</div></div>
    <div class="row" style="justify-content:flex-end;gap:8px;"><div class="item">A</div><div class="item alt">B</div><div class="item alt2">C</div></div>
    <div class="row" style="justify-content:space-between;"><div class="item">A</div><div class="item alt">B</div><div class="item alt2">C</div></div>
    <div class="row" style="justify-content:space-around;"><div class="item">A</div><div class="item alt">B</div><div class="item alt2">C</div></div>
    <div class="row" style="justify-content:space-evenly;"><div class="item">A</div><div class="item alt">B</div><div class="item alt2">C</div></div>
  </div>
  <div class="sec">
    <h2>4. align-items: stretch / flex-start / center / flex-end (height: 54px)</h2>
    <div class="row" style="gap:8px;height:54px;align-items:stretch;">
      <div class="item">stretch 1</div><div class="item alt" style="align-self:flex-start">start</div>
      <div class="item alt2" style="align-self:center">center</div><div class="item" style="align-self:flex-end">end</div>
    </div>
  </div>
  <div class="sec">
    <h2>5. flex-wrap: wrap + row-gap: 6px / column-gap: 10px</h2>
    <div class="row" style="flex-wrap:wrap;row-gap:6px;column-gap:10px;">
      <div class="item" style="width:140px">Card 1 (140px)</div>
      <div class="item alt" style="width:140px">Card 2 (140px)</div>
      <div class="item alt2" style="width:140px">Card 3 (140px)</div>
      <div class="item" style="width:140px">Card 4 (140px)</div>
      <div class="item alt" style="width:140px">Card 5 (140px)</div>
      <div class="item alt2" style="width:140px">Card 6 (140px)</div>
    </div>
  </div>
  <div class="sec">
    <h2>6. flex-direction: row-reverse &amp; column</h2>
    <div class="row" style="flex-direction:row-reverse;gap:8px;"><div class="item">First</div><div class="item alt">Second</div><div class="item alt2">Third</div></div>
    <div class="row" style="flex-direction:column;gap:6px;width:240px;"><div class="item">Col 1</div><div class="item alt">Col 2</div><div class="item alt2">Col 3</div></div>
  </div>
</body></html>`,
    },

    // 5. CSS Grid
    {
      id: 'micro-grid',
      group: 'micro',
      name: 'CSS Grid Tracks, Spans & Auto-Rows',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-grid</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9.5pt; color: #0f172a; margin: 0; }
  h2 { font-size: 10pt; margin: 0 0 6px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; }
  .sec { margin-bottom: 14px; }
  .grid { display: grid; background: #f1f5f9; border: 1px solid #cbd5e1; padding: 8px; }
  .cell { background: #1e293b; color: #ffffff; padding: 8px 10px; border-radius: 4px; font-weight: 700; font-size: 8.5pt; }
  .red { background: #be123c; }
  .blue { background: #1d4ed8; }
  .teal { background: #0f766e; }
</style></head><body>
  <div class="sec">
    <h2>1. Mixed Fixed + Fractional Tracks: 80px 1fr 2fr (gap: 10px)</h2>
    <div class="grid" style="grid-template-columns: 80px 1fr 2fr; gap: 10px;">
      <div class="cell">80px</div><div class="cell blue">1fr</div><div class="cell teal">2fr</div>
      <div class="cell red">80px R2</div><div class="cell">1fr R2</div><div class="cell blue">2fr R2</div>
    </div>
  </div>
  <div class="sec">
    <h2>2. repeat(4, 1fr) with gap: 8px 12px</h2>
    <div class="grid" style="grid-template-columns: repeat(4, 1fr); row-gap: 8px; column-gap: 12px;">
      <div class="cell">1</div><div class="cell blue">2</div><div class="cell teal">3</div><div class="cell red">4</div>
      <div class="cell red">5</div><div class="cell">6</div><div class="cell blue">7</div><div class="cell teal">8</div>
    </div>
  </div>
  <div class="sec">
    <h2>3. repeat(3, minmax(110px, 1fr)) + grid-column &amp; grid-row Spans</h2>
    <div class="grid" style="grid-template-columns: repeat(3, minmax(110px, 1fr)); gap: 8px;">
      <div class="cell red" style="grid-column: 1 / 4;">Full Banner (grid-column: 1 / 4)</div>
      <div class="cell blue" style="grid-row: span 2;">Sidebar (grid-row: span 2)</div>
      <div class="cell" style="grid-column: span 2;">Top Content (grid-column: span 2)</div>
      <div class="cell teal">Bottom Left</div>
      <div class="cell">Bottom Right</div>
    </div>
  </div>
  <div class="sec">
    <h2>4. Implicit Auto-Rows (grid-auto-rows: 38px) &amp; Alignment</h2>
    <div class="grid" style="grid-template-columns: repeat(3, 1fr); grid-auto-rows: 38px; gap: 8px; align-items: center;">
      <div class="cell">Row 1 A</div><div class="cell blue">Row 1 B</div><div class="cell teal">Row 1 C</div>
      <div class="cell red">Row 2 A</div><div class="cell">Row 2 B</div><div class="cell blue">Row 2 C</div>
    </div>
  </div>
</body></html>`,
    },

    // 6. Tables (border-collapse, auto vs fixed, colspan/rowspan, valign, multi-page thead + break-after: avoid)
    {
      id: 'micro-tables',
      group: 'micro',
      name: 'Tables: Collapse, Layout, Spans & Repeating Thead',
      html: (() => {
        const rows = [];
        for (let g = 1; g <= 5; g++) {
          rows.push(`<tr class="grp"><td colspan="4">Group ${g} — Section Header (break-after: avoid)</td></tr>`);
          for (let i = 1; i <= 7; i++) {
            const idx = (g - 1) * 7 + i;
            rows.push(
              `<tr><td>ITEM-${String(idx).padStart(3, '0')}</td><td>Standard multi-page ledger row #${idx}</td><td class="num">${idx * 12}</td><td class="num">$${(idx * 42.5).toFixed(2)}</td></tr>`
            );
          }
        }
        return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-tables</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; color: #0f172a; margin: 0; }
  h2 { font-size: 10pt; margin: 0 0 6px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; }
  table { width: 100%; margin-bottom: 14px; font-size: 8.5pt; }
  .t-collapse { border-collapse: collapse; table-layout: auto; }
  .t-collapse th, .t-collapse td { border: 1px solid #64748b; padding: 6px 8px; text-align: left; }
  .t-collapse th { background: #0f172a; color: #ffffff; }
  .t-separate { border-collapse: separate; border-spacing: 6px 4px; table-layout: fixed; background: #f1f5f9; border: 1px solid #94a3b8; }
  .t-separate th, .t-separate td { border: 1px solid #334155; padding: 6px; background: #ffffff; text-align: left; }
  .t-separate th { background: #1d4ed8; color: #ffffff; }
  .num { text-align: right !important; font-family: "IBM Plex Mono", monospace; }
  .t-multi { border-collapse: collapse; table-layout: fixed; }
  .t-multi thead th { background: #0f172a; color: #ffffff; border: 1px solid #0f172a; padding: 5px 6px; text-align: left; }
  .t-multi td { border: 1px solid #cbd5e1; padding: 4px 6px; }
  .t-multi tr.grp { break-after: avoid; page-break-after: avoid; }
  .t-multi tr.grp td { background: #e2e8f0; font-weight: 700; color: #0f172a; }
</style></head><body>
  <h2>1. border-collapse: collapse + table-layout: auto + colspan/rowspan + vertical-align</h2>
  <table class="t-collapse">
    <thead><tr><th>Col A</th><th>Col B (wider content column)</th><th>Col C</th><th>Col D</th></tr></thead>
    <tbody>
      <tr>
        <td rowspan="2" style="vertical-align:middle;background:#eff6ff;"><strong>rowspan=2<br>middle</strong></td>
        <td style="vertical-align:top;height:36px;">vertical-align: top</td>
        <td colspan="2" style="vertical-align:bottom;background:#fef2f2;">colspan=2, vertical-align: bottom</td>
      </tr>
      <tr>
        <td>Second row cell</td>
        <td class="num">100.00</td>
        <td class="num">250.50</td>
      </tr>
    </tbody>
  </table>
  <h2>2. border-collapse: separate (border-spacing: 6px 4px) + table-layout: fixed</h2>
  <table class="t-separate">
    <thead><tr><th style="width:25%">25%</th><th style="width:50%">50%</th><th style="width:25%">25%</th></tr></thead>
    <tbody><tr><td>Cell 1</td><td>Fixed middle column content</td><td class="num">$99.00</td></tr></tbody>
  </table>
  <h2>3. Multi-Page Repeating &lt;thead&gt; + &lt;tr&gt; break-after: avoid</h2>
  <table class="t-multi">
    <thead><tr><th style="width:18%">SKU</th><th style="width:48%">Description</th><th style="width:14%" class="num">Qty</th><th style="width:20%" class="num">Amount</th></tr></thead>
    <tbody>${rows.join('\n')}</tbody>
  </table>
</body></html>`;
      })(),
    },

    // 7. Paged Media (@page, @page :first, break-before, break-inside, natural overflow)
    {
      id: 'micro-paged-media',
      group: 'micro',
      name: 'Paged Media: @page, :first & Break Controls',
      html: (() => {
        const items = [];
        for (let i = 1; i <= 24; i++) {
          items.push(
            `<div class="entry"><strong>Clause ${i}.</strong> Natural multi-page flow item verifying exact vertical cadence, margin spacing, and page-break boundary match against Blink.</div>`
          );
        }
        return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-paged-media</title><style>
  @page { size: A4; margin: 22mm 16mm 20mm 16mm; }
  @page :first { margin-top: 12mm; margin-bottom: 16mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.45; color: #0f172a; margin: 0; }
  .banner { background: #0f172a; color: #ffffff; padding: 14px 16px; border-radius: 6px; margin-bottom: 14px; }
  .banner h1 { margin: 0 0 4px 0; font-size: 14pt; }
  .banner p { margin: 0; font-size: 9pt; color: #cbd5e1; }
  .entry { border-left: 3px solid #cbd5e1; padding: 6px 10px; margin-bottom: 8px; background: #f8fafc; }
  .keep-card { break-inside: avoid; page-break-inside: avoid; border: 2px solid #be123c; border-radius: 6px; padding: 12px 14px; background: #fff1f2; margin: 14px 0; }
  .forced-page { break-before: page; page-break-before: always; border: 2px solid #1d4ed8; border-radius: 6px; padding: 14px; background: #eff6ff; }
</style></head><body>
  <div class="banner">
    <h1>Paged Media Parity Test (@page :first margin-top: 12mm)</h1>
    <p>Subsequent pages use @page margin: 22mm 16mm 20mm 16mm.</p>
  </div>
  ${items.join('\n')}
  <div class="keep-card">
    <strong>Atomic Card (break-inside: avoid)</strong>
    <p style="margin: 6px 0 0 0;">Line 1 of indivisible block.</p>
    <p style="margin: 4px 0 0 0;">Line 2 of indivisible block.</p>
    <p style="margin: 4px 0 0 0;">Line 3 of indivisible block.</p>
    <p style="margin: 4px 0 0 0;">Line 4 of indivisible block.</p>
  </div>
  <div class="forced-page">
    <h2 style="margin:0 0 6px 0;font-size:12pt;">Forced Page Break Section (break-before: page)</h2>
    <p style="margin:0;">This block must always begin at the top of a new page with standard 22mm top margin.</p>
  </div>
</body></html>`;
      })(),
    },

    // 8. Visuals (Borders, Radius, Shadows, Gradients, Opacity, Transforms)
    {
      id: 'micro-visuals',
      group: 'micro',
      name: 'Borders, Radius, Shadows, Gradients & Transforms',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-visuals</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; color: #0f172a; margin: 0; }
  h2 { font-size: 10pt; margin: 0 0 8px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; }
  .sec { margin-bottom: 16px; }
  .row { display: flex; gap: 12px; align-items: center; }
  .b { flex: 1; padding: 10px; text-align: center; background: #f8fafc; }
  .r { width: 100px; height: 54px; display: flex; align-items: center; justify-content: center; background: #1e293b; color: #ffffff; font-weight: 700; font-size: 8pt; }
  .sh { flex: 1; padding: 12px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px; text-align: center; }
  .grad { flex: 1; height: 48px; border-radius: 6px; color: #ffffff; font-weight: 700; font-size: 8pt; padding: 6px 8px; }
  .op { flex: 1; padding: 10px; background: #be123c; color: #ffffff; font-weight: 700; text-align: center; border-radius: 4px; }
  .tr-wrap { display: flex; gap: 28px; padding: 16px 20px; background: #f8fafc; border: 1px solid #cbd5e1; }
  .tr { padding: 8px 14px; border: 2px solid #be123c; color: #be123c; font-weight: 700; background: #fff1f2; }
</style></head><body>
  <div class="sec">
    <h2>1. Border Styles (solid, dashed, dotted, double, per-side)</h2>
    <div class="row">
      <div class="b" style="border:2px solid #0f172a;">2px solid</div>
      <div class="b" style="border:2px dashed #1d4ed8;">2px dashed</div>
      <div class="b" style="border:2px dotted #be123c;">2px dotted</div>
      <div class="b" style="border:4px double #0f766e;">4px double</div>
      <div class="b" style="border-top:3px solid #be123c;border-right:2px solid #1d4ed8;border-bottom:3px solid #0f766e;border-left:4px solid #0f172a;">Per-side</div>
    </div>
  </div>
  <div class="sec">
    <h2>2. Border-Radius (4px, 12px, 50% pill, 50% circle, asymmetric)</h2>
    <div class="row">
      <div class="r" style="border-radius:4px;">4px</div>
      <div class="r" style="border-radius:12px;">12px</div>
      <div class="r" style="border-radius:999px;">pill</div>
      <div class="r" style="width:54px;height:54px;border-radius:50%;background:#be123c;">50%</div>
      <div class="r" style="border-radius:16px 4px 16px 4px;background:#1d4ed8;">16/4/16/4</div>
    </div>
  </div>
  <div class="sec">
    <h2>3. Box-Shadow (soft drop, hard offset, colored glow)</h2>
    <div class="row" style="padding:8px 4px;">
      <div class="sh" style="box-shadow: 0 3px 8px rgba(15,23,42,0.22);">0 3px 8px rgba</div>
      <div class="sh" style="box-shadow: 5px 5px 0 #0f172a;">5px 5px 0 solid</div>
      <div class="sh" style="box-shadow: 0 4px 12px rgba(190,18,60,0.35);">Crimson shadow</div>
    </div>
  </div>
  <div class="sec">
    <h2>4. Linear Gradients (to right, to bottom, 45deg, 90deg, 135deg)</h2>
    <div class="row" style="margin-bottom:8px;">
      <div class="grad" style="background:linear-gradient(to right, #0f172a, #be123c);">to right</div>
      <div class="grad" style="background:linear-gradient(to bottom, #1d4ed8, #10b981);">to bottom</div>
      <div class="grad" style="background:linear-gradient(to bottom right, #0f172a, #be123c, #f59e0b);">to bottom right</div>
    </div>
    <div class="row">
      <div class="grad" style="background:linear-gradient(0deg, #0f172a, #3b82f6);">0deg (up)</div>
      <div class="grad" style="background:linear-gradient(45deg, #be123c, #f59e0b);">45deg</div>
      <div class="grad" style="background:linear-gradient(90deg, #0f766e, #38bdf8);">90deg (right)</div>
      <div class="grad" style="background:linear-gradient(135deg, #09090c, #9f1239);">135deg</div>
    </div>
  </div>
  <div class="sec">
    <h2>5. Opacity (1.0, 0.7, 0.4, 0.15)</h2>
    <div class="row">
      <div class="op" style="opacity:1.0">opacity: 1.0</div>
      <div class="op" style="opacity:0.7">opacity: 0.7</div>
      <div class="op" style="opacity:0.4">opacity: 0.4</div>
      <div class="op" style="opacity:0.15">opacity: 0.15</div>
    </div>
  </div>
  <div class="sec">
    <h2>6. Transforms (rotate, scale, translate)</h2>
    <div class="tr-wrap">
      <div class="tr" style="transform: rotate(-6deg);">rotate(-6deg)</div>
      <div class="tr" style="transform: rotate(10deg);">rotate(10deg)</div>
      <div class="tr" style="transform: scale(1.15);">scale(1.15)</div>
      <div class="tr" style="transform: translate(12px, 6px);">translate(12,6)</div>
    </div>
  </div>
</body></html>`,
    },

    // 9. Media (PNG Alpha, JPEG) & Inline SVG
    {
      id: 'micro-media-svg',
      group: 'micro',
      name: 'PNG Alpha, JPEG & Inline SVG Primitives',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-media-svg</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9.5pt; color: #0f172a; margin: 0; }
  h2 { font-size: 10pt; margin: 0 0 8px 0; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; }
  .sec { margin-bottom: 16px; }
  .media-row { display: flex; gap: 18px; align-items: center; }
  .card { border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; background: #f8fafc; text-align: center; }
  .alpha-bg { display: inline-block; padding: 8px; background: #fde68a; border: 1px solid #d97706; border-radius: 4px; }
  .svg-box { border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; background: #ffffff; }
</style></head><body>
  <div class="sec">
    <h2>1. Raster Images: RGBA Alpha PNG (on amber backdrop) &amp; Baseline JPEG</h2>
    <div class="media-row">
      <div class="card">
        <div class="alpha-bg"><img src="${alphaPngUri}" width="64" height="64" alt="alpha"></div>
        <div style="margin-top:6px;font-size:8pt;">PNG RGBA Alpha 64×64</div>
      </div>
      <div class="card">
        <img src="${SAMPLE_JPEG_DATA_URI}" width="64" height="64" style="border-radius:6px;" alt="jpeg">
        <div style="margin-top:6px;font-size:8pt;">JPEG RGB 64×64 (radius 6px)</div>
      </div>
      <div class="card">
        <img src="${SAMPLE_JPEG_DATA_URI}" width="96" height="48" alt="scaled">
        <div style="margin-top:6px;font-size:8pt;">JPEG Scaled 96×48</div>
      </div>
    </div>
  </div>
  <div class="sec">
    <h2>2. Inline SVG: viewBox, Rects, Circles, Paths (Arcs &amp; Beziers) &amp; Text Baseline/Anchor</h2>
    <div class="svg-box">
      <svg xmlns="http://www.w3.org/2000/svg" width="480" height="220" viewBox="0 0 480 220">
        <rect x="1" y="1" width="478" height="218" rx="6" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>
        <!-- Shapes -->
        <rect x="16" y="16" width="84" height="52" rx="8" fill="#1d4ed8" stroke="#0f172a" stroke-width="2"/>
        <circle cx="152" cy="42" r="26" fill="#be123c" fill-opacity="0.85" stroke="#0f172a" stroke-width="2"/>
        <polygon points="220,16 250,68 190,68" fill="#0f766e" stroke="#0f172a" stroke-width="1.5"/>
        <!-- Donut Arc (path A) -->
        <path d="M 320 20 A 30 30 0 1 1 292 60" fill="none" stroke="#be123c" stroke-width="10"/>
        <path d="M 292 60 A 30 30 0 0 1 320 20" fill="none" stroke="#0f172a" stroke-width="10"/>
        <text x="320" y="54" text-anchor="middle" font-family="IBM Plex Sans" font-size="11" font-weight="bold" fill="#0f172a">68%</text>
        <!-- Cubic Bezier Curve -->
        <path d="M 380 68 C 395 10, 445 10, 460 68" fill="none" stroke="#7c3aed" stroke-width="3"/>
        <line x1="380" y1="68" x2="460" y2="68" stroke="#94a3b8" stroke-width="1" stroke-dasharray="4 3"/>
        <!-- Text Baseline & Anchor Reference Lines -->
        <line x1="20" y1="130" x2="460" y2="130" stroke="#ef4444" stroke-width="0.75"/>
        <line x1="240" y1="100" x2="240" y2="200" stroke="#3b82f6" stroke-width="0.75"/>
        <text x="240" y="130" text-anchor="start" font-family="IBM Plex Sans" font-size="14" fill="#0f172a">anchor=start Agy</text>
        <line x1="20" y1="162" x2="460" y2="162" stroke="#ef4444" stroke-width="0.75"/>
        <text x="240" y="162" text-anchor="middle" font-family="IBM Plex Sans" font-size="14" font-weight="bold" fill="#0f172a">anchor=middle Agy</text>
        <line x1="20" y1="194" x2="460" y2="194" stroke="#ef4444" stroke-width="0.75"/>
        <text x="240" y="194" text-anchor="end" font-family="IBM Plex Mono" font-size="13" fill="#1d4ed8">anchor=end 123</text>
      </svg>
    </div>
  </div>
</body></html>`,
    },

    // 10. Turkish UTF-8 & Casing
    {
      id: 'micro-turkish-utf8',
      group: 'micro',
      name: 'Turkish UTF-8 Diacritics, Currencies & Casing',
      html: `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><title>micro-turkish-utf8</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.5; color: #0f172a; margin: 0; }
  h1 { font-size: 15pt; margin: 0 0 10px 0; border-bottom: 2px solid #be123c; padding-bottom: 6px; }
  .card { border: 1px solid #cbd5e1; border-radius: 6px; padding: 12px 14px; margin-bottom: 12px; background: #f8fafc; }
  .mono { font-family: "IBM Plex Mono", monospace; }
  .upper { text-transform: uppercase; font-weight: 700; color: #be123c; }
  .lower { text-transform: lowercase; color: #1d4ed8; }
</style></head><body>
  <h1>İstanbul — Şirket Mali Özet &amp; Türkçe Karakter Testi</h1>
  <div class="card">
    <div><strong>Küçük/Büyük Harfler:</strong> ğ ü ş i ö ç — Ğ Ü Ş İ Ö Ç — I ı İ i</div>
    <div><strong>Pangram (Regular):</strong> Pijamalı hasta yağız şoföre çabucak güvendi.</div>
    <div><strong>Pangram (Bold):</strong> <strong>Pijamalı hasta yağız şoföre çabucak güvendi.</strong></div>
    <div><strong>Pangram (Italic):</strong> <em>Pijamalı hasta yağız şoföre çabucak güvendi.</em></div>
    <div class="mono">Mono Regular: ğüşiöçĞÜŞİÖÇ · ₺114.600,00 · €3.180,00 · £940,50</div>
    <div class="mono"><strong>Mono Bold: ğüşiöçĞÜŞİÖÇ · ₺114.600,00 · €3.180,00 · £940,50</strong></div>
  </div>
  <div class="card">
    <div>lang="tr" text-transform: uppercase → <span class="upper">istanbul şirket faturası — giriş bilgileri</span></div>
    <div>lang="tr" text-transform: lowercase → <span class="lower">İSTANBUL ŞİRKET FATURASI — IŞIKLI BİLGİ</span></div>
  </div>
  <div class="card">
    <strong>Semboller &amp; Noktalama:</strong> ₺ (TL) · € (EUR) · $ (USD) · £ (GBP) · — (em-dash) · – (en-dash) · • (bullet) · © 2026 Kuzey Bulut Teknolojileri A.Ş.
  </div>
</body></html>`,
    },

    // 11. HarfBuzz + Blink I18n Edge Cases (Arabic/Persian/Urdu, Devanagari dev2, Thai, Hebrew, Blink RTL & Logical Props)
    {
      id: 'micro-i18n-edgecases',
      group: 'micro',
      name: 'HarfBuzz + Blink I18n Edge Cases (AR/FA/UR, Dev2, Thai, Hebrew, RTL Layout)',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-i18n-edgecases</title><style>
  @page { size: A4; margin: 11mm; }
  * { box-sizing: border-box; }
  body {
    font-family: "IBM Plex Sans", "Noto Sans Arabic", "Noto Sans Devanagari", "Noto Sans Thai", "Noto Sans Hebrew", sans-serif;
    font-size: 8.5pt;
    line-height: 1.38;
    color: #0f172a;
    margin: 0;
  }
  .hdr {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    border-bottom: 2px solid #0f172a;
    padding-bottom: 4px;
    margin-bottom: 8px;
  }
  .hdr h1 { margin: 0; font-size: 11.5pt; }
  .hdr .tag { font-family: "IBM Plex Mono", monospace; font-size: 7.5pt; color: #be123c; font-weight: 700; }
  .sec { margin-bottom: 8px; }
  .sec h2 {
    margin: 0 0 4px 0;
    font-size: 8.5pt;
    color: #1e293b;
    background: #f1f5f9;
    border-left: 3px solid #be123c;
    padding: 2px 6px;
  }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .box {
    border: 1px solid #cbd5e1;
    border-radius: 4px;
    padding: 4px 7px;
    background: #ffffff;
  }
  .lbl {
    font-family: "IBM Plex Mono", monospace;
    font-size: 6.8pt;
    color: #64748b;
    display: block;
    margin-bottom: 1px;
  }
  .ar { font-family: "Noto Sans Arabic", "IBM Plex Sans", sans-serif; font-size: 9.5pt; line-height: 1.45; }
  .ar-fb { font-family: "IBM Plex Sans", "Noto Sans Arabic", sans-serif; font-size: 9.5pt; line-height: 1.45; }
  .dev { font-family: "Noto Sans Devanagari", "IBM Plex Sans", sans-serif; font-size: 9.5pt; line-height: 1.45; }
  .dev-fb { font-family: "IBM Plex Sans", "Noto Sans Devanagari", sans-serif; font-size: 9.5pt; line-height: 1.45; }
  .th { font-family: "Noto Sans Thai", "IBM Plex Sans", sans-serif; font-size: 9.5pt; line-height: 1.5; }
  .he { font-family: "Noto Sans Hebrew", "IBM Plex Sans", sans-serif; font-size: 9.5pt; line-height: 1.45; }
  .strip { padding: 2px 6px; margin-bottom: 3px; border: 1px solid #cbd5e1; background: #f8fafc; }
  .rtl-flex {
    display: flex;
    justify-content: space-between;
    gap: 6px;
    background: #f8fafc;
    border: 1px solid #cbd5e1;
    padding: 4px;
    margin-bottom: 4px;
  }
  .fitem { background: #1e293b; color: #ffffff; padding: 3px 7px; border-radius: 3px; font-size: 7.8pt; font-weight: 700; }
  .fitem.a { background: #be123c; }
  .fitem.b { background: #1d4ed8; }
  .rtl-grid {
    display: grid;
    grid-template-columns: 62px 1fr 1fr;
    gap: 5px;
    background: #f8fafc;
    border: 1px solid #cbd5e1;
    padding: 4px;
    margin-bottom: 4px;
  }
  .gcell { background: #e2e8f0; padding: 3px 6px; font-size: 7.8pt; border-radius: 2px; }
  .rtl-tbl { width: 100%; border-collapse: collapse; font-size: 7.8pt; margin-bottom: 4px; }
  .rtl-tbl th { background: #0f172a; color: #ffffff; padding: 3px 5px; border: 1px solid #0f172a; text-align: start; }
  .rtl-tbl td { padding: 3px 5px; border: 1px solid #cbd5e1; }
  .logical-demo {
    background: #fef2f2;
    border-top: 1px solid #cbd5e1;
    border-bottom: 1px solid #cbd5e1;
    border-inline-start: 4px solid #be123c;
    border-inline-end: 2px dashed #1d4ed8;
    padding-top: 3px;
    padding-bottom: 3px;
    padding-inline-start: 14px;
    padding-inline-end: 5px;
    margin-inline-start: 16px;
    margin-inline-end: 4px;
    font-size: 7.8pt;
  }
</style></head><body>
  <div class="hdr">
    <h1>HarfBuzz + Blink Real-World I18n Edge Cases</h1>
    <span class="tag">AR/FA/UR • DEV2 • THAI • HEBREW • RTL LAYOUT</span>
  </div>

  <div class="sec">
    <h2>1. Arabic / Persian / Urdu — Joining_Type, ZWNJ/ZWJ/Tatweel, GSUB/GPOS, UAX #9 W2/W7 &amp; N0</h2>
    <div class="grid2">
      <div class="box" dir="rtl">
        <span class="lbl" dir="ltr">Primary Noto Arabic: Joining, ZWNJ (می‌خواهم / ل‌ا), ZWJ, Tatweel</span>
        <div class="ar">بـبـب · ادذرزو · مـرحـبا · می‌خواهم · ل&#x200C;ا vs لا · ب&#x200D; &#x200D;ب&#x200D; &#x200D;ب</div>
        <span class="lbl" dir="ltr">Persian &amp; Urdu Letters (پ چ ژ گ ک ی ے ه ہ) + Lam-Alef + Shadda Order</span>
        <div class="ar">پژوهش، چگونگی، گفت&#x200C;وگو، کتاب&#x200C;های، ہمدردی، بچے · لا لأ لإ لآ بلا الله</div>
        <div class="ar">تشكيل: الش&#x0651;&#x064E;مْسُ (S+F) · الش&#x064E;&#x0651;مْسُ (F+S) · الش&#x0650;&#x0651;د&#x0651;&#x064E;ةُ (K+S)</div>
      </div>
      <div class="box" dir="rtl">
        <span class="lbl" dir="ltr">Fallback IBM→Noto (ZWNJ/ZWJ sticky) + UAX #9 W2/W7, N0 &amp; Mixed URL/Email</span>
        <div class="ar-fb">فارسی: می‌خواهم (ل&#x200C;ا / ب&#x200D;) · (العربية [2026]) «اقتباس»</div>
        <div class="ar-fb">تاريخ 2026-12-28 · مبلغ $1,250.50 · نسبة 100% · أرقام ١٢٣٤ ۱۲۳۴</div>
        <div class="ar-fb">الموقع https://bloodpdf.dev/v1?a=1&amp;b=2 البريد dev@bloodpdf.dev</div>
      </div>
    </div>
  </div>

  <div class="sec">
    <h2>2. Devanagari (dev2) — Multi-Consonant i-Matra, Repha, Conjuncts, abvm/blwm/dist &amp; ZWJ/ZWNJ Halant</h2>
    <div class="grid2">
      <div class="box">
        <span class="lbl">i-Matra Conjunct Reorder + Repha + Nukta/Rakar/Conjuncts</span>
        <div class="dev">स्थिति · हिन्दी · प्रिंट · स्त्रि · निश्चित · दृष्टि</div>
        <div class="dev">धर्म · सूर्य · कार्य · अर्पण · कार्तिक · पूर्णं · क़लम · राष्ट्र · द्वारा · विद्या</div>
      </div>
      <div class="box">
        <span class="lbl">Primary vs Fallback (IBM→Deva) ZWJ / ZWNJ Halant &amp; Eyelash Ra</span>
        <div class="dev">Primary: क्ष (lig) · क्&#x200D;ष (ZWJ half) · क्&#x200C;ष (ZWNJ halant) · र्&#x200D;य vs र्य</div>
        <div class="dev-fb">Fallback: क्ष · क्&#x200D;ष · क्&#x200C;ष · स्थिति · प्रिंट · सूर्य</div>
      </div>
    </div>
  </div>

  <div class="sec">
    <h2>3. Thai (SARA AM + Tone/Above-Vowel GPOS) &amp; 4. Hebrew (Dagesh + Shin/Sin + Niqqud + BiDi R)</h2>
    <div class="grid2">
      <div class="box">
        <span class="lbl">Thai: SARA AM (U+0E33) Decomp + Tone &amp; Above-Vowel mark/mkmk</span>
        <div class="th">น้ำ · ทำ · คำ · ก่ำ · จำนำ · ต่ำ · ช้ำ · ผู้ใหญ่ · พื้นดิน · นี้ · พี่ · กิ๊บ · ปุ๋ย · ญิ๋ง</div>
      </div>
      <div class="box" dir="rtl">
        <span class="lbl" dir="ltr">Hebrew: Dagesh + Shin/Sin Dot + Niqqud + BiDi R Number Rule (W2/W4/W5)</span>
        <div class="he">שָׁלוֹם · בְּרֵאשִׁית · שְׂמֹאל · הַמֶּלֶךְ · תִּשְׁעָה · מִשְׁפָּט</div>
        <div class="he">תאריך 2026-12-28 · מחיר ₪1,250.50 · (100%) [עברית]</div>
      </div>
    </div>
  </div>

  <div class="sec">
    <h2>5. Chromium / Blink Layout &amp; Metrics — Strut, Space Width, RTL Flex/Grid/Table &amp; Logical Properties</h2>
    <div class="grid2">
      <div class="box">
        <span class="lbl">Primary vs Fallback Strut (line-height: normal vs 1.4) &amp; Space Width</span>
        <div class="strip" style="font-family:'IBM Plex Sans','Noto Sans Arabic',sans-serif;font-size:9pt;line-height:normal;">LH normal (IBM→AR): Latin مرحبا بالعالم 2026</div>
        <div class="strip" style="font-family:'Noto Sans Arabic','IBM Plex Sans',sans-serif;font-size:9pt;line-height:normal;">LH normal (AR→IBM): Latin مرحبا بالعالم 2026</div>
        <div class="strip" style="font-family:'IBM Plex Sans','Noto Sans Arabic',sans-serif;font-size:9pt;line-height:1.4;">LH 1.4 (IBM→AR): A B C مرحبا بك يا صديقي</div>
        <div class="strip" style="font-family:'IBM Plex Sans','Noto Sans Thai',sans-serif;font-size:9pt;line-height:normal;">LH normal (IBM→TH): Text น้ำ พื้นดิน ผู้ใหญ่</div>
        <span class="lbl" style="margin-top:4px;">CSS Logical Properties (border/padding/margin-inline-start &amp; -end)</span>
        <div dir="ltr" class="logical-demo">LTR logical: start=4px crimson left, pad-s=14px, margin-s=16px</div>
        <div dir="rtl" class="logical-demo" style="margin-top:3px;">RTL logical: start=4px crimson right, pad-s=14px, margin-s=16px</div>
      </div>
      <div class="box">
        <span class="lbl">dir="rtl" Flexbox, CSS Grid &amp; HTML Table</span>
        <div class="rtl-flex" dir="rtl">
          <div class="fitem a">1 أولاً</div>
          <div class="fitem b">2 ثانياً</div>
          <div class="fitem">3 ثالثاً</div>
        </div>
        <div class="rtl-grid" dir="rtl">
          <div class="gcell" style="background:#dbeafe;">62px أ</div>
          <div class="gcell">1fr ب</div>
          <div class="gcell" style="background:#ffe4e6;">1fr ج</div>
          <div class="gcell" style="grid-column:1 / 3;background:#dcfce7;">span 2 د</div>
          <div class="gcell">هـ</div>
        </div>
        <table class="rtl-tbl" dir="rtl">
          <thead><tr><th style="width:45%;">البند</th><th style="width:25%;">الكمية</th><th style="width:30%;">المبلغ</th></tr></thead>
          <tbody>
            <tr><td>خدمة معالجة الخطوط</td><td>2</td><td>$400.00</td></tr>
            <tr><td colspan="2" style="background:#f1f5f9;font-weight:700;">الإجمالي (colspan=2)</td><td style="font-weight:700;">$400.00</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</body></html>`,
    },

    // 12. v1.4 + Blink Audit Edge Cases (#38-#42, #52-#55, abspos replaced/RTL, row-stretch flex:1, rel pct/RTL, z-index:0)
    {
      id: 'micro-v14-blink-audit',
      group: 'micro',
      name: 'v1.4 & Blink Audit (#38-#42, #52-#55, Abspos Replaced/RTL, Flex:1, Rel-Pos, z-index:0)',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>micro-v14-blink-audit</title><style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.35; margin: 0; color: #0f172a; }
  h2 { font-size: 9.5pt; margin: 8pt 0 4pt 0; color: #334155; border-bottom: 0.75pt solid #cbd5e1; padding-bottom: 2pt; }
  .row2 { display: flex; gap: 10pt; margin-bottom: 6pt; }
  .w-1\\/2 { width: 50%; background: #dbeafe; padding: 3pt 6pt; border: 0.75pt solid #93c5fd; }
  .p\\:x { background: #ffedd5; padding: 3pt 6pt; border: 0.75pt solid #fdba74; }
  .t-\\[11pt\\] { font-size: 11pt; font-weight: 700; }
  .\\32 xl { color: #b91c1c; }
  table.demo { width: 100%; border-collapse: collapse; margin-bottom: 6pt; }
  table.demo th, table.demo td { border: 0.75pt solid #94a3b8; padding: 4pt 6pt; font-size: 8.5pt; }
  table.demo thead tr { background: #f1f5f9; }
</style></head><body>
  <h2>1. #38 Tailwind Escaped Selectors</h2>
  <div class="row2">
    <div class="w-1/2 t-[11pt]">.w-1\\/2 + .t-\\[11pt\\]</div>
    <div class="p:x 2xl" style="flex:1;">.p\\:x + .\\32 xl</div>
  </div>

  <h2>2. #40/#53 Abspos inset:0, margin:auto, Replaced SVG &amp; RTL</h2>
  <div class="row2">
    <div style="position:relative;width:130pt;height:66pt;border:1pt solid #0f172a;background:#f8fafc;">
      <div style="position:absolute;inset:4pt;background:#fee2e2;">inset:4pt</div>
      <div style="position:absolute;inset:0;margin:auto;width:64pt;height:20pt;background:#2563eb;color:#fff;text-align:center;line-height:20pt;">CENTER</div>
    </div>
    <div style="position:relative;width:120pt;height:66pt;border:1pt solid #0f172a;background:#f8fafc;">
      <svg width="32" height="32" viewBox="0 0 32 32" style="position:absolute;inset:0;margin:auto;background:#dc2626;"><circle cx="16" cy="16" r="10" fill="#ffffff"/></svg>
    </div>
    <div dir="rtl" style="position:relative;width:140pt;height:66pt;border:1pt solid #0f172a;background:#f8fafc;">
      <div style="position:absolute;left:8pt;right:14pt;width:54pt;height:22pt;top:6pt;background:#0284c7;color:#fff;padding:2pt 4pt;">RTL-OC</div>
      <div style="position:absolute;inset:34pt 0 6pt 0;margin:0 auto;width:160pt;background:#10b981;color:#fff;padding:2pt 4pt;">RTL-WIDE</div>
    </div>
  </div>

  <h2>3. #41 Stacking Context (td Abspos + z-index:0 vs z-index:auto)</h2>
  <div class="row2">
    <div style="flex:1;">
      <table class="demo" style="margin-top:8pt;">
        <tr style="background:#dbeafe;"><td style="width:45pt;">R1</td><td style="position:relative;"><div style="position:absolute;top:-6pt;left:6pt;width:84pt;height:26pt;background:#ffffff;border:1pt solid #dc2626;padding:2pt 4pt;">BADGE-OVER</div></td></tr>
        <tr style="background:#fde68a;"><td>R2</td><td>Next row stays behind badge</td></tr>
      </table>
    </div>
    <div style="width:140pt;padding-top:4pt;">
      <div style="position:relative;z-index:0;width:120pt;height:36pt;background:#e2e8f0;">
        <div style="position:absolute;top:6pt;left:8pt;width:96pt;height:34pt;z-index:99;background:#dc2626;color:#fff;padding:2pt 4pt;">Z99-IN-Z0</div>
      </div>
      <div style="position:relative;z-index:1;margin-top:-18pt;width:120pt;height:28pt;background:#1d4ed8;color:#fff;padding:2pt 4pt;">Z1-ON-TOP</div>
    </div>
  </div>

  <h2>4. #42 Flex &amp; Grid on &lt;td&gt; + #54 Row-Stretched Column flex:1</h2>
  <table class="demo">
    <tr>
      <td style="display:flex;align-items:center;justify-content:space-between;background:#eef2ff;"><span>Flex-L</span><span>Flex-R</span></td>
      <td>Tall 1<br>Tall 2<br>Tall 3</td>
    </tr>
    <tr>
      <td style="display:grid;grid-template-columns:1fr 1fr;gap:4pt;background:#ecfdf5;"><div>G1</div><div>G2</div></td>
      <td>Row 2<br>Second line</td>
    </tr>
  </table>
  <div style="display:flex;height:96pt;border:1pt solid #0f172a;margin-bottom:6pt;">
    <div style="width:70pt;background:#f1f5f9;padding:4pt;">Sidebar</div>
    <div style="flex:1;display:flex;flex-direction:column;background:#fef2f2;">
      <div style="flex:1;background:#dbeafe;padding:4pt;">Nested flex:1 top</div>
      <div style="background:#bbf7d0;padding:4pt;">Pinned bottom</div>
    </div>
  </div>

  <h2>5. #55 Relative Inline, Indefinite % Top &amp; RTL Left+Right</h2>
  <div style="border:0.75pt solid #94a3b8;padding:4pt 6pt;margin-bottom:4pt;">
    <span style="position:relative;top:50%;color:#dc2626;">PCT50-ZERO</span> In-flow text
  </div>
  <div style="border:0.75pt solid #94a3b8;padding:4pt 6pt 4pt 24pt;margin-bottom:4pt;">
    <span style="position:relative;left:-14pt;background:#fef08a;">REL</span>Sibling stays put
  </div>
  <div dir="rtl" style="width:200pt;border:0.75pt solid #94a3b8;padding:4pt 6pt;margin-bottom:6pt;">
    <span style="position:relative;left:30pt;right:10pt;background:#fde68a;">RTL-RIGHT-WINS</span>
  </div>

  <h2>6. #39 tbody break-before:page + #52 Wrapped display:table Split</h2>
  <table class="demo">
    <thead><tr><th>Section</th><th>Detail</th></tr></thead>
    <tbody><tr><td>Part A</td><td>Before forced tbody page break</td></tr></tbody>
    <tbody style="break-before:page;"><tr><td>Part B</td><td>Page 2 with repeated thead</td></tr></tbody>
  </table>
  <figure style="display:table;margin:6pt 0 0 0;width:100%;">
    <table class="demo">
      <thead><tr><th>Wrapped Row</th><th>Value</th></tr></thead>
      <tbody>${Array.from({ length: 38 }, (_, i) => `<tr><td>Row ${i + 1}</td><td>Val ${i + 1}</td></tr>`).join('')}</tbody>
    </table>
  </figure>
</body></html>`,
    },
  ];
}

// ============================================================================
// CLI Argument Parsing & Main Runner
// ============================================================================

function parseArgs(argv) {
  const opts = {
    filter: null,
    outDir: join(tmpdir(), 'bloodpdf-chrome-parity'),
    dpi: 150,
    json: false,
    ci: false,
    checkCli: true,
    chromePath: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--filter' && argv[i + 1]) {
      opts.filter = argv[++i]
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (a === '--out' && argv[i + 1]) {
      opts.outDir = resolve(argv[++i]);
    } else if (a === '--dpi' && argv[i + 1]) {
      opts.dpi = Number(argv[++i]);
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--ci') {
      opts.ci = true;
    } else if (a === '--no-cli') {
      opts.checkCli = false;
    } else if (a === '--chrome' && argv[i + 1]) {
      opts.chromePath = argv[++i];
    } else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/chrome-parity.mjs [--filter a,b] [--out dir] [--dpi 150] [--json] [--ci] [--no-cli] [--chrome path]`);
      process.exit(0);
    }
  }
  return opts;
}

async function buildCorpus() {
  const { PRESETS } = await import(PRESETS_URL);
  const cases = [];

  // Group 1: All 13 web/presets.js presets (including rtl-arabic & world-scripts)
  for (const p of PRESETS) {
    cases.push({
      id: `preset-${p.id}`,
      group: 'preset',
      name: p.name,
      html: p.html,
      pageSize: p.pageSize || 'A4',
      landscape: Boolean(p.landscape),
      sampleStress: p.id === 'stress50' || p.id === 'stress100',
    });
  }

  // Group 2: The 4 real-world QA fixtures (when present)
  const qaFiles = [
    '01-turkish-efatura.html',
    '02-multipage-contract.html',
    '03-financial-ledger.html',
    '04-receipt-shipping.html',
  ];
  for (const fn of qaFiles) {
    const fullPath = join(DEFAULT_QA_DIR, fn);
    if (existsSync(fullPath)) {
      cases.push({
        id: `qa-${fn.replace(/\.html$/, '')}`,
        group: 'qa',
        name: fn,
        html: readFileSync(fullPath, 'utf8'),
        pageSize: 'A4',
        landscape: false,
      });
    }
  }

  // Group 3: 3 rich QA reports (external fixtures when present, programmatic fallbacks otherwise)
  for (const r of buildRichQaFallbacks()) {
    const fullPath = join(DEFAULT_RICH_QA_DIR, r.file);
    const external = existsSync(fullPath);
    cases.push({
      id: r.id,
      group: 'rich-qa',
      name: external ? r.file : `${r.name} (fallback)`,
      html: external ? readFileSync(fullPath, 'utf8') : r.fallbackHtml,
      pageSize: 'A4',
      landscape: false,
    });
  }

  // Group 4: 11 targeted CSS & I18n 1:1 parity micro-tests
  for (const m of buildMicroTests()) {
    cases.push({
      ...m,
      pageSize: 'A4',
      landscape: false,
    });
  }

  return cases;
}

function selectSamplePages(totalPages, isStress) {
  if (!isStress) return null; // rasterize every page
  const set = new Set([1, 2, Math.min(25, totalPages), totalPages]);
  return Array.from(set)
    .filter((p) => p >= 1 && p <= totalPages)
    .sort((a, b) => a - b);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const log = (...args) => {
    if (opts.json) console.error(...args);
    else console.log(...args);
  };

  mkdirSync(opts.outDir, { recursive: true });
  const tempWork = mkdtempSync(join(tmpdir(), 'bloodpdf-parity-work-'));
  const chromeProfileDir = join(tempWork, 'chrome-profile');
  mkdirSync(chromeProfileDir, { recursive: true });

  const chromePath = findChromeBinary(opts.chromePath);
  const { fonts, styleTag } = loadBundledFonts();
  const { createEngine } = await import(SDK_URL);

  let corpus = await buildCorpus();
  if (opts.filter) {
    corpus = corpus.filter((c) =>
      opts.filter.some(
        (f) => c.id.toLowerCase().includes(f) || c.group.toLowerCase().includes(f)
      )
    );
  }
  if (opts.ci && !opts.filter) {
    // Fast CI smoke gate covers all micro tests + non-stress, Blink-supported presets
    // (preset-gcpm uses W3C CSS GCPM Level 3 which Chromium does not implement; covered by E2E + Dual-Oracle)
    corpus = corpus.filter(
      (c) => c.id !== 'preset-stress50' && c.id !== 'preset-stress100' && c.id !== 'preset-gcpm'
    );
  }

  log(`Chrome Parity Harness — ${corpus.length} cases | DPI=${opts.dpi} | Out=${opts.outDir}`);
  log(`Chrome: ${chromePath}`);

  const cliAvailable = opts.checkCli && existsSync(DIST_CLI);
  const cliFontArgs = fonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);

  const makeWasmEngine = async () => {
    const eng = await createEngine(DIST_WASM);
    for (const f of fonts) {
      eng.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
    }
    return eng;
  };

  let wasmEngine = await makeWasmEngine();
  const chrome = new ChromeCdpSession(chromePath, chromeProfileDir);

  const results = [];
  const cleanup = async () => {
    await chrome.close();
    try {
      wasmEngine.dispose();
    } catch {}
    rmSync(tempWork, { recursive: true, force: true });
  };

  process.on('SIGINT', async () => {
    await cleanup();
    process.exit(130);
  });

  try {
    await chrome.launch();

    for (const tc of corpus) {
      const caseDir = join(opts.outDir, tc.id);
      mkdirSync(caseDir, { recursive: true });

      const chromeHtmlPath = join(tempWork, `${tc.id}-chrome.html`);
      const rawHtmlPath = join(tempWork, `${tc.id}-raw.html`);
      writeFileSync(chromeHtmlPath, injectFontStyleForChrome(tc.html, styleTag), 'utf8');
      writeFileSync(rawHtmlPath, tc.html, 'utf8');

      // 1. Render with Headless Chrome
      const tChrome0 = performance.now();
      const chromePdf = await chrome.renderHtmlToPdf(chromeHtmlPath, {
        landscape: tc.landscape,
      });
      const chromeMs = Number((performance.now() - tChrome0).toFixed(1));
      const chromePdfPath = join(caseDir, 'chrome.pdf');
      writeFileSync(chromePdfPath, chromePdf);
      const chromePages = countPdfPages(chromePdf);
      const chromeOsFallbackFonts = extractChromeOsFallbackFonts(chromePdf);

      // 2. Render with bloodpdf Wasm
      let wasmPdf = null;
      let wasmPages = 0;
      let wasmMs = 0;
      let wasmError = null;
      try {
        const res = wasmEngine.renderDetailed(tc.html, {
          pageSize: tc.pageSize,
          landscape: tc.landscape,
        });
        wasmPdf = res.pdf;
        wasmPages = res.pageCount;
        wasmMs = Number(res.renderMs.toFixed(1));
      } catch (err) {
        wasmError = String(err && err.message ? err.message : err);
        // Recreate Wasm engine in case of trap
        try {
          wasmEngine.dispose();
        } catch {}
        wasmEngine = await makeWasmEngine();
      }

      // 3. Render with Native CLI & verify SHA-256 === Wasm
      let cliWasmMatch = null;
      let cliError = null;
      let cliPdf = null;
      if (cliAvailable) {
        const cliPdfPath = join(tempWork, `${tc.id}-cli.pdf`);
        const cliArgs = [
          rawHtmlPath,
          ...cliFontArgs,
          '--page-size',
          tc.pageSize,
          ...(tc.landscape ? ['--landscape'] : []),
          '-o',
          cliPdfPath,
        ];
        const r = spawnSync(DIST_CLI, cliArgs, { encoding: 'utf8', timeout: 60_000 });
        if (r.status !== 0) {
          cliError = (r.stderr || `exit ${r.status}`).trim();
        } else {
          cliPdf = new Uint8Array(readFileSync(cliPdfPath));
          if (wasmPdf) {
            cliWasmMatch = sha256(cliPdf) === sha256(wasmPdf);
            if (!cliWasmMatch) {
              writeFileSync(join(caseDir, 'blood-cli.pdf'), cliPdf);
            }
          }
        }
      }

      // Choose bloodpdf PDF to compare visually (prefer Wasm, fallback to CLI if Wasm trapped)
      const bloodPdf = wasmPdf || cliPdf;
      const bloodPages = wasmPdf ? wasmPages : cliPdf ? countPdfPages(cliPdf) : 0;
      const bloodPdfPath = join(caseDir, 'blood.pdf');

      if (!bloodPdf) {
        results.push({
          id: tc.id,
          group: tc.group,
          name: tc.name,
          chromePages,
          bloodPages: 0,
          pageMatch: false,
          cliWasmMatch,
          wasmError,
          cliError,
          chromeMs,
          wasmMs,
          pages: [],
        });
        log(`FAIL  ${tc.id.padEnd(28)} chrome=${chromePages}p blood=ERR (${wasmError || cliError})`);
        continue;
      }

      writeFileSync(bloodPdfPath, bloodPdf);

      // 4. Rasterize pages via pdftoppm (and capture ALL Poppler stderr warnings/errors)
      const minPages = Math.min(chromePages, bloodPages);
      const sampled = selectSamplePages(minPages, Boolean(tc.sampleStress));
      const chromeRast = rasterizePages(
        chromePdfPath,
        join(tempWork, `${tc.id}-c`),
        opts.dpi,
        sampled
      );
      const bloodRast = rasterizePages(
        bloodPdfPath,
        join(tempWork, `${tc.id}-b`),
        opts.dpi,
        sampled
      );
      const chromePngs = chromeRast.pages;
      const bloodPngs = bloodRast.pages;
      const chromePopplerWarnings = chromeRast.warnings;
      const bloodPopplerWarnings = bloodRast.warnings;
      const popplerOk = bloodPopplerWarnings.length === 0;

      const pageMetrics = [];
      const compareCount = Math.min(chromePngs.length, bloodPngs.length);
      for (let i = 0; i < compareCount; i++) {
        const pageNum = chromePngs[i].page;
        const cImg = decodePng(readFileSync(chromePngs[i].path));
        const bImg = decodePng(readFileSync(bloodPngs[i].path));
        const { metrics, sideBySidePng } = compareAndRenderDiff(cImg, bImg);
        const diffPath = join(caseDir, `page-${String(pageNum).padStart(2, '0')}-diff.png`);
        writeFileSync(diffPath, sideBySidePng);
        pageMetrics.push({
          page: pageNum,
          diffPath,
          ...metrics,
        });
      }

      const avg = (key) =>
        pageMetrics.length
          ? Number(
              (pageMetrics.reduce((s, p) => s + p[key], 0) / pageMetrics.length).toFixed(
                key === 'ssim' ? 5 : 3
              )
            )
          : 0;
      const minSsim = pageMetrics.length
        ? Math.min(...pageMetrics.map((p) => p.ssim))
        : 0;

      const summary = {
        id: tc.id,
        group: tc.group,
        name: tc.name,
        chromePages,
        bloodPages,
        pageMatch: chromePages === bloodPages,
        popplerOk,
        bloodPopplerWarnings,
        chromePopplerWarnings,
        chromeOsFallbackFonts,
        cliWasmMatch,
        wasmError,
        cliError,
        chromeMs,
        wasmMs,
        avgSsim: avg('ssim'),
        minSsim: Number(minSsim.toFixed(5)),
        avgMae: avg('mae'),
        avgRmse: avg('rmse'),
        avgDiffPct24: avg('diffPct24'),
        avgDiffPct8: avg('diffPct8'),
        totalDiffPxAny: pageMetrics.reduce((s, p) => s + p.diffPxAny, 0),
        totalDiffPx24: pageMetrics.reduce((s, p) => s + p.diffPx24, 0),
        maxChannelDiff: pageMetrics.length
          ? Math.max(...pageMetrics.map((p) => p.maxChannelDiff))
          : 0,
        anyDimMismatch: pageMetrics.some((p) => p.dimMismatch),
        pages: pageMetrics,
      };
      results.push(summary);

      const pgTag = summary.pageMatch
        ? `${chromePages}p=${bloodPages}p`
        : `${chromePages}p!=${bloodPages}p`;
      const cliTag =
        cliWasmMatch === null
          ? 'cli:skip'
          : cliWasmMatch
            ? 'cli=wasm'
            : 'cli!=wasm';
      const p1 = pageMetrics[0];
      const deltaTag =
        p1 && p1.topDeltaPx !== null
          ? `dTop=${p1.topDeltaPx >= 0 ? '+' : ''}${p1.topDeltaPx} dBot=${p1.bottomDeltaPx >= 0 ? '+' : ''}${p1.bottomDeltaPx}`
          : '';
      const statusTag = !summary.pageMatch ? 'PG! ' : !popplerOk ? 'POP!' : 'OK  ';
      const popTag = !popplerOk ? ` [POPPLER WARN(${bloodPopplerWarnings.length}): ${bloodPopplerWarnings[0]}]` : '';
      log(
        `${statusTag} ${tc.id.padEnd(28)} ${pgTag.padEnd(10)} SSIM=${summary.avgSsim.toFixed(4)} (min ${summary.minSsim.toFixed(4)}) MAE=${summary.avgMae.toFixed(2).padStart(5)} diff24=${summary.avgDiffPct24.toFixed(2).padStart(6)}% ${cliTag.padEnd(9)} ${deltaTag}${popTag}${wasmError ? ` [WASM ERR: ${wasmError}]` : ''}`
      );
    }

    const totalCases = results.length;
    const pageMatches = results.filter((r) => r.pageMatch).length;
    const popplerClean = results.filter((r) => r.popplerOk !== false).length;
    const totalBloodPopplerWarnings = results.reduce(
      (s, r) => s + (r.bloodPopplerWarnings ? r.bloodPopplerWarnings.length : 0),
      0
    );
    const totalChromePopplerWarnings = results.reduce(
      (s, r) => s + (r.chromePopplerWarnings ? r.chromePopplerWarnings.length : 0),
      0
    );
    const totalChromeOsFallbacks = results.reduce(
      (s, r) => s + (r.chromeOsFallbackFonts ? r.chromeOsFallbackFonts.length : 0),
      0
    );
    const cliMatches = results.filter((r) => r.cliWasmMatch === true).length;
    const cliChecked = results.filter((r) => r.cliWasmMatch !== null).length;
    const allValidResults = results.filter((r) => r.pages.length > 0);
    const chromeScored = allValidResults.filter((r) => r.id !== 'preset-gcpm');
    const validResults = chromeScored.length > 0 ? chromeScored : allValidResults;
    const excludedFromMean = allValidResults.length - validResults.length;
    const overallSsim = validResults.length
      ? Number(
          (validResults.reduce((s, r) => s + r.avgSsim, 0) / validResults.length).toFixed(5)
        )
      : 0;
    const overallDiff24 = validResults.length
      ? Number(
          (validResults.reduce((s, r) => s + r.avgDiffPct24, 0) / validResults.length).toFixed(3)
        )
      : 0;
    const overallMae = validResults.length
      ? Number(
          (validResults.reduce((s, r) => s + r.avgMae, 0) / validResults.length).toFixed(3)
        )
      : 0;

    const report = {
      timestamp: new Date().toISOString(),
      dpi: opts.dpi,
      outDir: opts.outDir,
      totals: {
        cases: totalCases,
        pageMatches,
        popplerClean,
        bloodPopplerWarnings: totalBloodPopplerWarnings,
        chromePopplerWarnings: totalChromePopplerWarnings,
        chromeOsFallbackFonts: totalChromeOsFallbacks,
        cliWasmMatches: cliMatches,
        cliWasmChecked: cliChecked,
        overallSsim,
        overallMae,
        overallDiffPct24: overallDiff24,
      },
      cases: results,
    };

    writeFileSync(join(opts.outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

    const meanScope = excludedFromMean > 0 ? ` (${validResults.length} Chrome cases, excl. preset-gcpm)` : '';
    log('─'.repeat(118));
    log(
      `SUMMARY: ${pageMatches}/${totalCases} exact page-count matches | CLI===Wasm ${cliMatches}/${cliChecked} | Poppler clean ${popplerClean}/${totalCases} (${totalBloodPopplerWarnings} blood warn, ${totalChromePopplerWarnings} chrome warn) | Chrome OS font fallbacks: ${totalChromeOsFallbacks} | Mean SSIM=${overallSsim.toFixed(4)} | Mean MAE=${overallMae.toFixed(2)} | Mean Diff(>24)=${overallDiff24.toFixed(2)}%${meanScope}`
    );
    log(`Report saved: ${join(opts.outDir, 'report.json')}`);

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }

    if (totalBloodPopplerWarnings > 0) {
      console.error(
        `Poppler warning gate failed: ${totalCases - popplerClean} case(s) emitted ${totalBloodPopplerWarnings} Poppler warning(s)/error(s) on bloodpdf.pdf`
      );
      process.exitCode = 1;
    }

    if (opts.ci) {
      const failedPages = results.filter((r) => !r.pageMatch || r.wasmError);
      const failedCli = results.filter((r) => r.cliWasmMatch === false);
      const failedSsim = validResults.filter((r) => r.avgSsim < 0.75);
      const meanFailed = overallSsim < 0.88;
      if (failedPages.length > 0 || failedCli.length > 0 || failedSsim.length > 0 || meanFailed) {
        console.error(
          `CI parity gate failed: ${failedPages.length} page/error failures, ${failedCli.length} CLI!=Wasm mismatches, ${failedSsim.length} cases below SSIM 0.75, mean SSIM=${overallSsim.toFixed(4)} (min 0.88)`
        );
        process.exitCode = 1;
      }
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
