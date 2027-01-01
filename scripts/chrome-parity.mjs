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
    // margins so Chromium does not subtract fallback margins before evaluating @media (max-width: ...).
    // Preserve bloodpdf's 15mm (42.52pt) RenderOptions.default() fallback for any side not defined in @page.
    const cssPageMargins = pageInfo?.result?.value?.cssPageMargins || {};
    const fallbackMargin = 42.52 / 72; // 15mm (42.52pt) matching bloodpdf RenderOptions.default()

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
  :where(html, body, button, input, select) { font-family: "IBM Plex Sans", sans-serif; }
  :where(code, pre, kbd, samp, tt, textarea) { font-family: "IBM Plex Mono", monospace; }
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

function buildBlinkAuditTests() {
  const b6SpanRows = [
    ...Array.from({ length: 13 }, (_, i) => `<tr style="height:22pt;"><td>Spanned Row ${i + 2}</td></tr>`),
    ...Array.from({ length: 6 }, (_, i) => `<tr><td>Post-Span ${i + 1}</td><td>Regular row after rowspan</td></tr>`),
    `<tr style="break-inside:auto;"><td>Tall Auto Row</td><td>${Array.from({ length: 10 }, (_, i) => `Tall row paragraph line ${i + 1} testing break-inside:auto splitting.`).join("<br>")}</td></tr>`,
  ].join("");
  const b6InnerRows = Array.from({ length: 24 }, (_, i) => `<tr style="height:18pt;"><td>In-${i + 1}</td><td>Nested value ${i + 1}</td></tr>`).join("");
  const b6StreamRows = Array.from({ length: 138 }, (_, i) => {
    const r = i + 1;
    const code = r === 135 ? "WIDECODE-2026-UNBREAKABLE-TOKEN" : "A1";
    if (r === 127) return `<tr><td rowspan="3" style="background:#fef3c7;">127-129</td><td>${code}</td><td>Rowspan crossing 128-row batch boundary</td></tr>`;
    if (r === 128 || r === 129) return `<tr><td>${code}</td><td>Row ${r} inside cross-batch rowspan</td></tr>`;
    return `<tr><td>${r}</td><td>${code}</td><td>Stream row ${r}</td></tr>`;
  }).join("");
  return [
    {
      id: 'blink-01-bfc-margins',
      group: 'blink',
      name: 'Blink 01: BFC Barriers, overflow:clip, contain & Margin Collapsing',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-01-bfc-margins</title><style>
  @page { size: A4; margin: 12mm; }
  html { background: #e2e8f0; margin: 8px; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.35; color: #0f172a; background: #ffffff; margin: 14px 0 0 0; }
  h1 { font-size: 11pt; margin: 22px 0 8px 0; background: #dbeafe; padding: 3px 6px; }
  .sec { border: 1px solid #94a3b8; margin-bottom: 10px; background: #f8fafc; }
  /* 1. overflow: clip MUST NOT establish BFC (margins collapse through, float protrudes, does not avoid float) */
  .clip-box { overflow: clip; background: #fef3c7; }
  .clip-box > .inner { margin: 18px 0; background: #f59e0b; color: #fff; padding: 4px 8px; }
  /* 2. contain: layout & display: flow-root MUST establish BFC */
  .bfc-contain { contain: layout; background: #dcfce7; margin-top: 8px; }
  .bfc-contain > .inner { margin: 16px 0; background: #16a34a; color: #fff; padding: 4px 8px; }
  .bfc-flowroot { display: flow-root; background: #e0e7ff; }
  .bfc-flowroot > .fl { float: left; width: 90px; height: 34px; background: #4338ca; color: #fff; padding: 4px; }
  /* 3. Parent-last-child bottom margin collapsing with min-height (< vs > content) & negative struts */
  .mh-small { min-height: 16px; background: #fce7f3; }
  .mh-small > .kid { height: 28px; margin-bottom: 20px; background: #db2777; color: #fff; padding: 2px 6px; }
  .mh-large { min-height: 54px; background: #ede9fe; }
  .mh-large > .kid { height: 24px; margin-bottom: 24px; background: #7c3aed; color: #fff; padding: 2px 6px; }
  .after-bar { background: #0f172a; color: #fff; padding: 3px 8px; margin-top: 8px; }
  /* 4. Nested self-collapsing chain with mixed pos/neg margins */
  .sc-outer { margin: 12px 0 -8px 0; }
  .sc-inner { margin: 26px 0 -14px 0; }
  /* 5. Block ::before and ::after margin collapsing */
  .pseudo-host { background: #ffedd5; }
  .pseudo-host::before { content: "BEFORE (m: 16px 0)"; display: block; margin: 16px 0; background: #ea580c; color: #fff; padding: 3px 6px; }
  .pseudo-host > .mid { margin: 12px 0 22px 0; background: #fdba74; padding: 3px 6px; }
  .pseudo-host::after { content: "AFTER (mt: 10px)"; display: block; margin-top: 10px; background: #9a3412; color: #fff; padding: 3px 6px; }
  /* 6. Indefinite percentage height inside auto & min-height parents */
  .indef-auto { background: #cffafe; padding: 4px; margin-top: 6px; }
  .indef-mh { min-height: 60px; background: #ccfbf1; padding: 4px; margin-top: 6px; }
  .pct50 { height: 50%; background: #0891b2; color: #fff; padding: 3px 6px; }
</style></head><body>
  <h1>1. html(m:8)+body(bg,mt:14)+h1(mt:22) → body &amp; h1 collapse to 22px below html margin</h1>
  <div class="sec">
    <div class="clip-box"><div class="inner">2a. overflow:clip — margin 18px collapses OUTSIDE yellow box</div></div>
    <div class="bfc-contain"><div class="inner">2b. contain:layout — margin 16px stays INSIDE green BFC</div></div>
    <div class="bfc-flowroot"><div class="fl">flow-root float</div><div style="margin-left:100px">2c. flow-root encloses 34px float</div></div>
  </div>
  <div class="sec">
    <div class="mh-small"><div class="kid">3a. min-height:16 &lt; 28px → mb:20 collapses out</div></div>
    <div class="after-bar">After 3a (expect 20px gap)</div>
    <div class="mh-large"><div class="kid">3b. min-height:54 &gt; 24px → mb:24 does NOT collapse out</div></div>
    <div class="after-bar">After 3b (expect 8px gap below 54px purple box)</div>
  </div>
  <div class="sec">
    <div style="background:#bae6fd;padding:4px;margin-bottom:10px">4. Before nested self-collapsing</div>
    <div class="sc-outer"><div class="sc-inner"></div></div>
    <div style="background:#7dd3fc;padding:4px;margin-top:6px">After chain (max +26, min -14 → +12px)</div>
  </div>
  <div class="sec">
    <div class="pseudo-host"><div class="mid">5. Middle child (mt:12, mb:22)</div></div>
  </div>
  <div class="sec">
    <div class="indef-auto"><div class="pct50">6a. height:50% in auto parent → auto</div></div>
    <div class="indef-mh"><div class="pct50">6b. height:50% in min-height-only parent → auto</div></div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-02-floats-sizing',
      group: 'blink',
      name: 'Blink 02: Floats, Clear, Intrinsic Sizing, aspect-ratio & Logical Props',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-02-floats-sizing</title><style>
  @page { size: A4; margin: 12mm; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.35; color: #0f172a; margin: 0; }
  .sec { border: 1px solid #94a3b8; padding: 6px; margin-bottom: 10px; display: flow-root; }
  /* 1. Stacked floats + narrow drop + overflow:hidden vs overflow:clip avoidance + nested-margin clear */
  .fl-l1 { float: left; width: 140px; height: 48px; background: #1d4ed8; color: #fff; padding: 4px; box-sizing: border-box; }
  .fl-l2 { float: left; width: 160px; height: 26px; background: #0284c7; color: #fff; padding: 4px; box-sizing: border-box; }
  .fl-r1 { float: right; width: 140px; height: 34px; background: #be123c; color: #fff; padding: 4px; box-sizing: border-box; }
  .fl-drop { float: left; width: 220px; height: 24px; background: #7c3aed; color: #fff; padding: 4px; box-sizing: border-box; }
  .avoid-hid { overflow: hidden; width: 320px; background: #bbf7d0; padding: 4px; box-sizing: border-box; }
  .noavoid-clip { overflow: clip; width: 320px; background: #fef08a; padding: 4px; box-sizing: border-box; }
  .clr-wrap { clear: left; background: #fee2e2; }
  .clr-wrap > p { margin: 28px 0 0 0; background: #ef4444; color: #fff; padding: 3px 6px; }
  /* 2. Float inside multicol */
  .mc { column-count: 2; column-gap: 16px; border: 1px dashed #64748b; padding: 6px; }
  .mc-fl { float: left; width: 64px; height: 36px; background: #0f766e; color: #fff; padding: 3px; margin: 0 6px 4px 0; box-sizing: border-box; }
  /* 3. Intrinsic sizing (min/max/fit-content/stretch) on blocks & floats */
  .kw-row { display: flow-root; margin-top: 4px; }
  .kw-box { background: #e0e7ff; border: 1px solid #4f46e5; padding: 3px 6px; margin-bottom: 4px; }
  .fl-minc { float: left; width: min-content; background: #fde68a; border: 1px solid #d97706; padding: 3px 6px; margin-right: 8px; }
  .fl-maxc { float: left; width: max-content; background: #d1fae5; border: 1px solid #059669; padding: 3px 6px; }
  /* 4. aspect-ratio edge cases */
  .ar-row { display: flex; gap: 10px; align-items: flex-start; }
  .ar-bb-zero { box-sizing: border-box; width: 44px; padding: 0 22px; aspect-ratio: 1 / 1; background: #dc2626; }
  .ar-clamped { width: auto; height: 90px; max-height: 45px; aspect-ratio: 2 / 1; background: #2563eb; color: #fff; font-size: 8pt; }
  .ar-dual { width: 80px; aspect-ratio: auto 2 / 1; background: #16a34a; color: #fff; font-size: 8pt; }
  /* 5. RTL block alignment, RTL pseudo block & CSS Logical Properties (2-value border-inline-width, clamp % margin-inline) */
  .rtl-box { direction: rtl; width: 320px; border: 1px solid #0f172a; padding: 6px; background: #f8fafc; }
  .rtl-box::before { content: "RTL-BEFORE-120"; display: block; width: 120px; background: #f97316; color: #fff; padding: 2px 4px; margin-bottom: 4px; }
  .log-card {
    inline-size: 200px;
    block-size: 32px;
    margin-inline: clamp(10px, 10%, 40px) 12px;
    padding-inline: 14px 4px;
    border-inline-style: solid;
    border-inline-width: 2px 10px;
    border-inline-color: #1d4ed8 #be123c;
    background: #eff6ff;
  }
</style></head><body>
  <div class="sec" style="width:420px;">
    <div class="fl-l1">L1 140×48</div>
    <div class="fl-r1">R1 140×34</div>
    <div class="fl-l2">L2 160×26 (drops)</div>
    <div class="fl-drop">L3 220×24</div>
    <div class="noavoid-clip">overflow:clip (320px) stays at top</div>
    <div class="avoid-hid">overflow:hidden (320px) avoids floats</div>
    <div class="clr-wrap"><p>clear:left wrapper with nested mt:28px (no double-advance)</p></div>
  </div>
  <div class="sec">
    <div class="mc">
      <div class="mc-fl">MC-FL</div>
      Text wrapping beside a float inside a two-column container should flow next to the teal float box rather than below it across columns.
    </div>
  </div>
  <div class="sec" style="width:360px;">
    <div class="kw-box" style="width:min-content">Alpha BetaGamma</div>
    <div class="kw-box" style="width:fit-content(140px)">Alpha BetaGamma Delta</div>
    <div class="kw-box" style="width:stretch;margin:0 18px">width: stretch (360 - 36 = 324px)</div>
    <div class="kw-row">
      <div class="fl-minc">Float MinContent Test</div>
      <div class="fl-maxc">Float MaxContent Test</div>
    </div>
  </div>
  <div class="sec">
    <div class="ar-row">
      <div class="ar-bb-zero"></div>
      <div class="ar-clamped">auto w, h:90, max-h:45, 2/1 → 90×45</div>
      <div class="ar-dual">auto 2/1 → 80×40</div>
    </div>
  </div>
  <div class="sec">
    <div class="rtl-box">
      <div class="log-card">RTL logical: biw 2/10, clamp margin</div>
    </div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-03-flexbox-deep',
      group: 'blink',
      name: 'Blink 03: Flexbox Deep (flex:1 0%, collapse, baseline, wrap-reverse, RTL)',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-03-flexbox-deep</title><style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; line-height: 1.3; margin: 0; color: #0f172a; }
  h2 { font-size: 9pt; margin: 7pt 0 3pt 0; border-bottom: 0.75pt solid #cbd5e1; padding-bottom: 1.5pt; color: #1e293b; }
  .box { display: flex; background: #f1f5f9; border: 1pt solid #64748b; padding: 4pt; margin-bottom: 5pt; }
  .it { background: #1d4ed8; color: #fff; padding: 3pt 6pt; font-weight: 700; font-size: 8pt; }
  .r { background: #be123c; } .g { background: #0f766e; } .a { background: #b45309; } .p { background: #6d28d9; }
</style></head><body>
  <h2>1. flex:1 (0% vs 0px) in Auto-Height Column + overflow:hidden &amp; inline-flex</h2>
  <div style="display:flex;gap:8pt;margin-bottom:5pt;">
    <div class="box" style="flex-direction:column;width:150pt;gap:4pt;">
      <div class="it" style="flex:1;overflow:hidden;">Auto-col flex:1 + overflow:hidden (must NOT collapse!)</div>
      <div class="it r" style="flex:1 1 0px;overflow:hidden;">Explicit 0px + overflow:hidden</div>
    </div>
    <div style="flex:1;border:0.75pt dashed #94a3b8;padding:4pt;">
      <div class="box" style="display:inline-flex;gap:4pt;">
        <div class="it g" style="flex:1;">inline-flex flex:1 A</div>
        <div class="it a" style="flex:1;">inline-flex flex:1 B</div>
      </div>
    </div>
  </div>

  <h2>2. visibility:collapse + gap &amp; flex-grow &lt; 1 &amp; Weighted flex-shrink + min-width</h2>
  <div class="box" style="gap:12pt;width:300pt;">
    <div class="it" style="height:20pt;">Vis 1</div>
    <div class="it r" style="visibility:collapse;height:44pt;width:120pt;">Collapsed Strut</div>
    <div class="it g" style="height:20pt;">Vis 2</div>
  </div>
  <div class="box" style="width:300pt;gap:0;">
    <div class="it" style="flex:0.2 0 40pt;">g=0.2</div>
    <div class="it g" style="flex:0.3 0 40pt;">g=0.3 (50% free stays empty)</div>
  </div>
  <div class="box" style="width:200pt;gap:0;">
    <div class="it" style="flex:0 1 120pt;min-width:105pt;">sh=1 b=120 min=105</div>
    <div class="it r" style="flex:0 2 120pt;min-width:0;">sh=2 b=120</div>
    <div class="it g" style="flex:0 1 60pt;min-width:0;">sh=1 b=60</div>
  </div>

  <h2>3. Auto Min-Size: overflow visible vs hidden vs clip + flex-basis:content</h2>
  <div class="box" style="width:210pt;gap:4pt;">
    <div class="it" style="flex:1;overflow:visible;">UnbreakableVisibleWord</div>
    <div class="it r" style="flex:1;overflow:hidden;">UnbreakableHiddenWord</div>
    <div class="it g" style="flex:1;overflow:clip;">UnbreakableClipWord</div>
  </div>
  <div class="box" style="width:260pt;gap:4pt;">
    <div class="it p" style="width:40pt;flex-basis:content;">flex-basis:content ignores width:40pt</div>
    <div class="it a" style="flex:1;">rest</div>
  </div>

  <h2>4. align-items:baseline + margin-top:auto &amp; wrap-reverse + align-content</h2>
  <div class="box" style="height:56pt;align-items:baseline;gap:6pt;">
    <div class="it" style="font-size:14pt;padding-top:10pt;">Big 14pt</div>
    <div class="it g" style="font-size:8pt;">Small 8pt</div>
    <div class="it r" style="margin-top:auto;height:38pt;">auto-mt (must NOT shift baseline!)</div>
  </div>
  <div class="box" style="flex-wrap:wrap-reverse;height:78pt;align-content:space-between;align-items:baseline;width:240pt;gap:4pt;">
    <div class="it" style="width:100pt;font-size:12pt;">L1-A</div>
    <div class="it g" style="width:100pt;font-size:8pt;">L1-B</div>
    <div class="it r" style="width:100pt;">L2-A</div>
    <div class="it a" style="width:100pt;">L2-B</div>
  </div>

  <h2>5. row-reverse + order Paint Order, RTL left/right &amp; Overflowing margin:auto</h2>
  <div style="display:flex;gap:10pt;margin-bottom:5pt;">
    <div class="box" style="flex-direction:row-reverse;width:150pt;">
      <div class="it" style="order:2;width:70pt;">DOM1/ord2</div>
      <div class="it r" style="order:1;width:70pt;margin-right:-24pt;">DOM2/ord1</div>
    </div>
    <div class="box" style="flex-direction:row-reverse;width:120pt;overflow:visible;">
      <div class="it g" style="flex:0 0 150pt;margin-left:auto;">Rev-Overflow-AutoM</div>
    </div>
    <div class="box" dir="rtl" style="justify-content:left;width:140pt;gap:4pt;">
      <div class="it p">RTL-L1</div><div class="it a">RTL-L2</div>
    </div>
  </div>

  <h2>6. Wrapped Column-Flex + min-height Column % Child &amp; Multi-Page Row Flex</h2>
  <div style="display:flex;gap:8pt;margin-bottom:5pt;">
    <div class="box" style="flex-direction:column;flex-wrap:wrap;height:64pt;width:220pt;gap:4pt;align-content:stretch;">
      <div class="it" style="height:26pt;">C1-1</div><div class="it r" style="height:26pt;">C1-2</div>
      <div class="it g" style="height:26pt;">C2-1</div><div class="it a" style="height:26pt;">C2-2</div>
    </div>
    <div class="box" style="flex-direction:column;min-height:64pt;width:160pt;gap:4pt;">
      <div class="it p" style="height:50%;">height:50% in min-height col</div>
      <div class="it g" style="flex:1;">flex:1 filler</div>
    </div>
  </div>
  <div class="box" style="flex-wrap:wrap;gap:6pt;">
    <div class="it" style="width:48%;height:95pt;">Row 1 Left</div><div class="it g" style="width:48%;height:95pt;">Row 1 Right</div>
    <div class="it r" style="width:48%;height:95pt;">Row 2 Left</div><div class="it a" style="width:48%;height:95pt;">Row 2 Right</div>
    <div class="it p" style="width:48%;height:95pt;">Row 3 Left</div><div class="it" style="width:48%;height:95pt;">Row 3 Right</div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-04-grid-deep',
      group: 'blink',
      name: 'Blink 04: CSS Grid Deep (subgrid, spanning §11.5, auto-fill, areas, RTL)',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-04-grid-deep</title><style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; line-height: 1.3; margin: 0; color: #0f172a; }
  h2 { font-size: 9pt; margin: 7pt 0 3pt 0; border-bottom: 0.75pt solid #cbd5e1; padding-bottom: 1.5pt; color: #1e293b; }
  .g { display: grid; background: #f1f5f9; border: 1pt solid #64748b; padding: 4pt; margin-bottom: 5pt; }
  .c { background: #1e293b; color: #fff; padding: 3pt 5pt; font-weight: 700; font-size: 7.5pt; }
  .b { background: #1d4ed8; } .r { background: #be123c; } .t { background: #0f766e; } .a { background: #b45309; } .p { background: #6d28d9; }
</style></head><body>
  <h2>1. Spanning Items §11.5 (minmax max cap &amp; unequal 1fr 2fr) + Indefinite 1fr 2fr Rows</h2>
  <div style="display:flex;gap:8pt;margin-bottom:5pt;">
    <div class="g" style="grid-template-columns:minmax(auto,45pt) auto;gap:4pt;width:210pt;">
      <div class="c r" style="grid-column:1 / 3;min-width:160pt;">Span 160pt across minmax(auto,45pt) auto</div>
      <div class="c b">C1 (must be 45pt)</div><div class="c t">C2 (gets rest)</div>
    </div>
    <div class="g" style="grid-template-columns:1fr 1fr;grid-template-rows:1fr 2fr;gap:4pt;width:190pt;">
      <div class="c b" style="height:24pt;">R1 1fr (24pt)</div><div class="c">R1-B</div>
      <div class="c t">R2 2fr (must be 48pt!)</div><div class="c a">R2-B</div>
    </div>
  </div>

  <h2>2. repeat(auto-fill, minmax(75pt, 140pt)) + fit-content(40%) Auto Row + Fixed Row Stretch Overflow</h2>
  <div class="g" style="grid-template-columns:repeat(auto-fill, minmax(75pt, 140pt));gap:6pt;width:432pt;">
    <div class="c b">AF-1</div><div class="c t">AF-2</div><div class="c r">AF-3 (must be 3 cols, not 5!)</div>
  </div>
  <div class="g" style="grid-template-columns:140pt 1fr;grid-template-rows:22pt fit-content(40%);gap:4pt;width:340pt;">
    <div class="c r">Overflowing fixed 22pt stretched row<br>Line 2<br>Line 3</div>
    <div class="c b">Normal 22pt</div>
    <div class="c t">Row 2 fit-content(40%) on auto height</div>
    <div class="c a">Row 2-B</div>
  </div>

  <h2>3. Subgrid (Row Card Alignment + gap:0 Override + Padding)</h2>
  <div class="g" style="grid-template-columns:1fr 1fr;gap:6pt;width:380pt;">
    <div style="grid-row:span 2;display:grid;grid-template-rows:subgrid;background:#dbeafe;border:1pt solid #2563eb;padding:3pt;row-gap:0;">
      <div class="c b">Short Header</div>
      <div class="c t">Tall Body Line 1<br>Tall Body Line 2<br>Tall Body Line 3</div>
    </div>
    <div style="grid-row:span 2;display:grid;grid-template-rows:subgrid;background:#fee2e2;border:1pt solid #dc2626;padding:3pt;">
      <div class="c r">Header Two<br>Second Line</div>
      <div class="c a">Short Body</div>
    </div>
  </div>

  <h2>4. grid-template-areas Implicit -start/-end Lines, Negative Lines &amp; Sparse Step-2 Cursor</h2>
  <div style="display:flex;gap:8pt;margin-bottom:5pt;">
    <div class="g" style="grid-template-columns:60pt 80pt 60pt;grid-template-areas:'hdr hdr hdr' 'nav main main';gap:4pt;">
      <div class="c b" style="grid-area:hdr;">hdr</div>
      <div class="c t" style="grid-column:nav-start / main-end;grid-row:nav-start;">nav-start / main-end</div>
      <div class="c r" style="grid-column:-5 / -4;grid-row:1;">neg -5/-4</div>
    </div>
    <div class="g" style="grid-template-columns:repeat(4, 38pt);gap:3pt;">
      <div class="c" style="grid-column:2;grid-row:1;">Lock C2</div>
      <div class="c b" style="grid-row:1;grid-column:span 2;">Step2 span2</div>
      <div class="c r" style="grid-row:1;">Step2 sparse (must be C5, NOT C1!)</div>
    </div>
  </div>

  <h2>5. Abspos Grid Items (span &amp; RTL) + RTL justify-items:left &amp; margin:auto Overflow</h2>
  <!-- Monolithic inline-grid avoids Chromium 159's Page.printToPDF OOF block-fragmentation bug on non-monolithic display:grid -->
  <div style="margin-bottom:5pt;">
    <div class="g" style="display:inline-grid;vertical-align:top;margin-right:8pt;position:relative;grid-template-columns:repeat(3, 52pt);grid-template-rows:32pt 32pt;gap:4pt;padding:6pt;">
      <div class="c">1</div><div class="c">2</div><div class="c">3</div>
      <div class="c">4</div><div class="c">5</div><div class="c">6</div>
      <div class="c r" style="position:absolute;grid-column:2 / span 2;grid-row:1 / span 2;inset:3pt;opacity:0.85;">abs 2/span2</div>
    </div><div class="g" dir="rtl" style="display:inline-grid;vertical-align:top;position:relative;grid-template-columns:55pt 55pt 55pt;grid-template-rows:32pt 32pt;gap:4pt;justify-items:left;">
      <div class="c b" style="width:32pt;">RTL-L</div>
      <div class="c t" style="width:76pt;margin:0 auto;">OverflowM</div>
      <div class="c">3</div>
      <div class="c p" style="position:absolute;grid-column:1 / 3;grid-row:2;inset:2pt;">RTL-abs 1/3</div>
    </div>
  </div>

  <h2>6. Multi-Page Grid Fragmentation with grid-row: 1 / 7 Sidebar</h2>
  <div class="g" style="grid-template-columns:95pt 1fr;gap:6pt;">
    <div class="c p" style="grid-row:1 / 7;">Spanning Sidebar (rows 1..6)</div>
    <div class="c b" style="height:82pt;">Row 1 Card</div>
    <div class="c t" style="height:82pt;">Row 2 Card</div>
    <div class="c a" style="height:82pt;">Row 3 Card</div>
    <div class="c r" style="height:82pt;">Row 4 Card</div>
    <div class="c b" style="height:82pt;">Row 5 Card</div>
    <div class="c t" style="height:82pt;">Row 6 Card</div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-05-tables-sizing-borders',
      group: 'blink',
      name: 'Blink 05: Tables Sizing, Anonymous Fixup, Border Collapse & Align',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-05-tables-sizing-borders</title><style>
  @page { size: A4; margin: 10mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; line-height: 1.3; color: #0f172a; margin: 0; }
  h2 { font-size: 8.5pt; margin: 6pt 0 3pt; border-bottom: 0.75pt solid #cbd5e1; color: #334155; }
  table { margin-bottom: 5pt; font-size: 8pt; }
  .grid2 { display: flex; gap: 10pt; align-items: stretch; }
</style></head><body>

  <h2>1. Anonymous Fixup: display:block/flex td, orphan table-cells, OOF in tr</h2>
  <table style="width:100%; border-collapse:collapse;">
    <tr>
      <td style="display:flex; justify-content:space-between; border:2px solid #dc2626; background:#fee2e2; padding:3px;"><span>F1</span><span>F2</span></td>
      <td style="border:2px solid #1d4ed8; height:42px; padding:3px;">Tall Sibling</td>
    </tr>
    <tr style="position:relative;">
      <td style="display:block; background:#dcfce7; padding:2px;">Block-TD-1</td>
      <td style="display:block; background:#fef9c3; padding:2px;">Block-TD-2</td>
      <td style="border:1px solid #475569; padding:3px;">Col-2 Normal</td>
      <div style="position:absolute; right:4px; top:2px; background:#0f172a; color:#fff; padding:1px 4px; font-size:7pt;">TR-ABS</div>
    </tr>
  </table>
  <div style="margin-bottom:5pt;">
    <div style="display:table-cell; border:1px solid #64748b; padding:2px 6px; background:#f1f5f9;">Orphan Cell A</div>
    <div style="display:table-cell; border:1px solid #64748b; padding:2px 6px; background:#e2e8f0;">Orphan Cell B</div>
  </div>

  <h2>2. Fixed vs Auto: col width:0, proportional colspan, fixed in flex, styled caption</h2>
  <div class="grid2">
    <table style="table-layout:fixed; width:150px; border-collapse:collapse; border:1px solid #334155;">
      <colgroup><col style="width:0px;"><col></colgroup>
      <tr><td style="background:#fecaca;">Z</td><td style="padding:3px;">Supercalifragilisticexpialidocious</td></tr>
    </table>
    <table style="width:220px; border-collapse:collapse; background:#f8fafc;">
      <caption style="width:110px; margin:0 auto 2px; background:#dbeafe; border:1px solid #3b82f6;">Centered Cap</caption>
      <tr><td style="width:45px; border:1px solid #64748b;">45</td><td style="width:90px; border:1px solid #64748b;">90</td><td style="border:1px solid #64748b;">Auto</td></tr>
      <tr><td colspan="2" style="width:190px; border:1px solid #64748b; background:#fef3c7;">Colspan 190px (1:2)</td><td style="border:1px solid #64748b;">R2</td></tr>
    </table>
    <table style="border-collapse:collapse; background:#ecfdf5; border:1px solid #059669;">
      <tr><td style="padding:4px;">Flex Stretch H</td></tr>
    </table>
  </div>

  <h2>3. Border Collapse Priority (hidden, inset/outset/groove/ridge, col/tr/tbody, rgba corners)</h2>
  <table style="width:100%; border-collapse:collapse; border:3px solid #94a3b8;">
    <colgroup><col style="border:3px dashed #7c3aed;"><col><col></colgroup>
    <tbody>
      <tr style="border-bottom:4px solid #0284c7;">
        <td style="border-right:4px inset #dc2626; padding:4px;">inset(R) vs outset(L)</td>
        <td style="border-left:4px outset #16a34a; border-right:4px inset #dc2626; padding:4px;">inset(R) vs groove(L)</td>
        <td style="border-left:4px groove #2563eb; border-top:4px hidden; padding:4px;">hidden top beats table</td>
      </tr>
      <tr>
        <td style="border:4px solid rgba(15,23,42,0.35); padding:4px;">rgba corner 1</td>
        <td style="border:4px solid rgba(15,23,42,0.35); border-top:4px solid #dc2626; border-left:4px solid #2563eb; padding:4px;">H-red vs V-blue tie</td>
        <td style="border:4px solid rgba(15,23,42,0.35); padding:4px;">rgba corner 3</td>
      </tr>
    </tbody>
  </table>

  <h2>4. Separate (empty-cells:hide, caption-side:bottom) + Collapsed overflow:hidden border-radius</h2>
  <div class="grid2">
    <table style="border-collapse:separate; border-spacing:6px 4px; empty-cells:hide; border:1px solid #475569; background:#f8fafc;">
      <caption style="caption-side:bottom; font-weight:700;">Bottom Caption</caption>
      <tr>
        <td style="border:1px solid #0f172a; padding:4px 8px; background:#fff;">Filled</td>
        <td style="border:1px solid #0f172a; padding:4px 8px; background:#fee2e2;"></td>
        <td style="border:1px solid #0f172a; padding:4px 8px; background:#fef9c3;"><span style="visibility:hidden;">H</span></td>
        <td style="border:1px solid #0f172a; padding:4px 8px; background:#dbeafe;">&nbsp;</td>
      </tr>
    </table>
    <table style="border-collapse:collapse; border-radius:10px; overflow:hidden; width:190px;">
      <tr><td style="border:2px solid #0f172a; background:#fde68a; padding:6px;">Clipped</td><td style="border:2px solid #0f172a; background:#bfdbfe; padding:6px;">Corners</td></tr>
    </table>
  </div>

  <h2>5. tbody % Height, Baseline Align, visibility:collapse (col &amp; tr with rowspan), Empty Row</h2>
  <div class="grid2">
    <table style="height:80px; width:140px; border-collapse:collapse;">
      <tbody style="height:75%; background:#dbeafe;"><tr><td style="border:1px solid #334155;">tbody 75%</td></tr></tbody>
      <tbody style="background:#fef3c7;"><tr><td style="border:1px solid #334155;">tbody 25%</td></tr></tbody>
    </table>
    <table style="width:180px; border-collapse:collapse;">
      <tr>
        <td style="vertical-align:baseline; font-size:15pt; border:1px solid #64748b; padding:3px;">BIG</td>
        <td style="vertical-align:text-top; border:1px solid #64748b; padding:3px;">text-top=base</td>
        <td style="vertical-align:baseline; border:1px solid #64748b; padding:3px;"><div style="width:14px;height:14px;background:#ef4444;"></div></td>
      </tr>
    </table>
    <table style="width:170px; border-collapse:collapse;">
      <colgroup><col style="width:60px;"><col style="width:50px; visibility:collapse;"><col style="width:60px;"></colgroup>
      <tr style="visibility:collapse;"><td rowspan="2" style="border:1px solid #0f172a;">RS-Col</td><td>Hide</td><td>R0</td></tr>
      <tr><td style="border:1px solid #0f172a;">HidCol</td><td style="border:1px solid #0f172a;">Visible</td></tr>
    </table>
  </div>
  <table style="width:100%; border-collapse:collapse; background:#e2e8f0;"><tr style="height:18px;"></tr></table>
</body></html>`,
    },
    {
      id: 'blink-06-tables-fragmentation',
      group: 'blink',
      name: 'Blink 06: Tables Multi-Page Fragmentation, Rowspan, Nested & 140-Row Stream',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-06-tables-fragmentation</title><style>
  @page { size: A5; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; line-height: 1.3; color: #0f172a; margin: 0; }
  h2 { font-size: 9pt; margin: 0 0 4pt; border-bottom: 1px solid #cbd5e1; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 8pt; font-size: 8pt; }
  th, td { border: 1px solid #64748b; padding: 3pt 5pt; }
  thead th { background: #0f172a; color: #fff; border: 1px solid #0f172a; }
  tfoot td { background: #e2e8f0; font-weight: 700; border: 1px solid #334155; }
</style></head><body>

  <h2>1. Repeating thead/tfoot (row-0 thick red top border seam test) + Page-Crossing Rowspan Content</h2>
  <table>
    <thead><tr><th style="width:28%;">Group</th><th style="width:72%;">Item</th></tr></thead>
    <tfoot><tr><td colspan="2">Repeated Table Footer</td></tr></tfoot>
    <tbody>
      <!-- Row 0 has thick red top border; must NOT contaminate Page 2 repeated thead seam -->
      <tr><td style="border-top:4px solid #dc2626;">Row 0</td><td style="border-top:4px solid #dc2626;">Red top on row 0 only</td></tr>
      <!-- Generate ~20 rows so rowspan=14 crosses Page 1 -> Page 2 with multi-line & middle-aligned text -->
      <tr>
        <td rowspan="14" style="vertical-align:middle; background:#eff6ff;">
          <strong>Span-14 Cell</strong><br>Line 2<br>Line 3<br>Line 4<br>Line 5<br>Line 6<br>Line 7<br>Line 8
        </td>
        <td>Spanned Row 1</td>
      </tr>
      ${b6SpanRows}
    </tbody>
    <tbody style="break-inside:avoid; background:#fefce8;">
      <tr><td>Keep-TB 1</td><td>Atomic tbody row 1</td></tr>
      <tr><td>Keep-TB 2</td><td>Atomic tbody row 2</td></tr>
      <tr><td>Keep-TB 3</td><td>Atomic tbody row 3</td></tr>
      <tr><td>Keep-TB 4</td><td>Atomic tbody row 4</td></tr>
    </tbody>
  </table>

  <h2 style="break-before:page;">2. Nested Table Splitting Inside 2-Cell Row + Forced Break in Multi-Cell Row</h2>
  <table>
    <thead><tr><th style="width:25%;">Sidebar</th><th style="width:75%;">Nested Content</th></tr></thead>
    <tbody>
      <tr>
        <td style="vertical-align:top; background:#f1f5f9;">Left col label</td>
        <td style="padding:0;">
          <table style="margin:0;">
            <thead><tr><th>Inner H1</th><th>Inner H2</th></tr></thead>
            <tbody>
              ${b6InnerRows}
            </tbody>
          </table>
          <p style="margin:4pt;">Before forced cell break</p>
          <p style="margin:4pt; break-before:page;">After forced break inside 2-cell row</p>
        </td>
      </tr>
    </tbody>
  </table>

  <h2 style="break-before:page;">3. 140-Row Auto Table: Multi-tbody Streaming + Wide Token at Row 135 (Beyond 128-Row Sample)</h2>
  <table style="table-layout:auto;">
    <thead><tr><th>#</th><th>Code</th><th>Notes</th></tr></thead>
    <tbody style="background:#f0fdf4;">
      <tr><td>S1</td><td>PRE</td><td>Leading 2-row summary tbody (must not be dropped!)</td></tr>
      <tr><td>S2</td><td>PRE</td><td>Second summary row</td></tr>
    </tbody>
    <tbody>
      ${b6StreamRows}
    </tbody>
  </table>
</body></html>`,
    },
    {
      id: 'blink-07-inline-breaking-decor',
      group: 'blink',
      name: 'Blink 07: Inline Chrome, vertical-align, Breaking, Line-Clamp & Decor/Shadow',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-07-inline-breaking-decor</title><style>
  @page { size: A4; margin: 11mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", "Noto Sans CJK Subset", "Noto Sans Arabic", sans-serif; font-size: 8.5pt; line-height: 1.4; color: #0f172a; margin: 0; }
  h2 { font-size: 8.5pt; margin: 7px 0 4px; padding: 2px 6px; background: #f1f5f9; border-left: 3px solid #1d4ed8; }
  .g2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .g3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
  .card { border: 1px solid #cbd5e1; padding: 5px 7px; background: #fff; }
  .slice-sp { background: linear-gradient(90deg, #dbeafe, #fde68a); border: 2px solid #1d4ed8; border-radius: 10px / 6px; padding: 1px 7px; box-decoration-break: slice; -webkit-box-decoration-break: slice; }
  .clone-sp { background: linear-gradient(90deg, #ffe4e6, #fef08a); border: 2px solid #be123c; border-radius: 50%; padding: 1px 7px; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
  .ib { display: inline-block; width: 54px; border: 1px solid #0f766e; background: #f0fdfa; padding: 2px 4px; font-size: 7.5pt; line-height: 1.25; }
  .pre-tab { white-space: pre-wrap; font-family: "IBM Plex Mono", monospace; font-size: 7.5pt; background: #f8fafc; border: 1px solid #94a3b8; padding: 3px 5px; margin: 0; }
  .ell { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; border: 1px solid #94a3b8; padding: 2px 5px; margin-bottom: 3px; }
  .clamp2 { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; border: 1px solid #7c3aed; padding: 3px 5px; background: #f5f3ff; }
  .clamp2 p { margin: 0; }
  .dec-prop { text-decoration: underline wavy #be123c 1.5px; text-underline-offset: 3px; font-size: 10pt; }
  .dec-sup { vertical-align: super; font-size: 7pt; text-decoration: underline #1d4ed8; }
  .sh1 { font-size: 13pt; font-weight: 700; color: #0f172a; text-shadow: 2px 2px 0 #cbd5e1, 4px 4px 3px rgba(29,78,216,0.45); }
</style></head><body>
  <h2>1. Multi-line Inline Chrome (slice vs clone, elliptical/% radius, gradient) &amp; Empty Strut</h2>
  <div class="g2">
    <div class="card" style="width:100%;">
      <div style="width:190px;line-height:1.8;">Prefix <span class="slice-sp">multi-line sliced span wrapping across three lines cleanly</span> suffix.</div>
      <div style="width:190px;line-height:1.8;margin-top:4px;">Prefix <span class="clone-sp">multi-line cloned span wrapping across lines</span> suffix.</div>
    </div>
    <div class="card">
      <div style="background:#fef9c3;border:1px solid #ca8a04;margin-bottom:4px;"><span style="border-top:2px solid #dc2626;padding-top:6px;line-height:26px;"></span></div>
      <div style="background:#ecfdf5;border:1px solid #059669;"><span style="font-size:22pt;line-height:30pt;"><span style="font-size:8pt;line-height:10pt;">Inner small inside tall outer strut</span></span></div>
    </div>
  </div>

  <h2>2. Nested vertical-align Subtrees &amp; inline-block Baselines (empty / multi-line / hidden / clip)</h2>
  <div class="g2">
    <div class="card" style="line-height:2.1;">
      Base<span style="vertical-align:super;font-size:7pt;background:#dbeafe;">sup+<span style="color:#be123c;vertical-align:baseline;">nested</span></span>
      <span style="vertical-align:top;font-size:7.5pt;background:#fef08a;">top<sub style="font-size:6pt;">sub</sub></span>
      <span style="vertical-align:text-top;font-size:7pt;background:#dcfce7;">t-top</span>
      <span style="vertical-align:text-bottom;font-size:7pt;background:#fce7f3;">t-bot</span>
      <span style="vertical-align:40%;font-size:7pt;background:#e0e7ff;">+40%</span>
      <span style="vertical-align:-4px;font-size:7pt;background:#fed7aa;">-4px</span>
    </div>
    <div class="card" style="line-height:1.5;">
      Base:
      <span class="ib" style="height:26px;"></span>
      <span class="ib">Line 1<br>Line 2</span>
      <span class="ib" style="overflow:hidden;height:26px;">Hid 1<br>Hid 2</span>
      <span class="ib" style="overflow:clip;height:26px;">Clip 1<br>Clip 2</span>
    </div>
  </div>

  <h2>3. white-space (pre-wrap / pre-line / break-spaces), tab-size, word-break &amp; overflow-wrap</h2>
  <div class="g3">
    <div class="card">
      <pre class="pre-tab" style="tab-size:4;">A	B	CD
123	4</pre>
      <pre class="pre-tab" style="tab-size:36px;margin-top:3px;width:fit-content;">A	B	C</pre>
    </div>
    <div class="card">
      <div style="width:74px;white-space:break-spaces;background:#fef2f2;border:1px solid #f43f5e;font-family:'IBM Plex Mono',monospace;font-size:8pt;">AA BB   CC</div>
      <div style="width:62px;word-break:break-all;border:1px solid #2563eb;margin-top:3px;">re&#x0301;sume&#x0301;co&#x0308;operate</div>
    </div>
    <div class="card">
      <div style="width:min-content;overflow-wrap:anywhere;border:1px solid #059669;padding:2px;">Supercalifragilistic</div>
      <div style="width:90px;word-break:keep-all;border:1px solid #d97706;margin-top:3px;">日本語テキスト、改行テスト</div>
    </div>
  </div>

  <h2>4. text-indent (neg/hanging/each-line), text-align-last, Ellipsis (LTR/RTL) &amp; Multi-Block line-clamp</h2>
  <div class="g3">
    <div class="card">
      <div style="padding-left:18px;text-indent:-14px;border-bottom:1px solid #e2e8f0;">Negative indent first line wrapping to second line.</div>
      <div style="text-indent:16px hanging;border-bottom:1px solid #e2e8f0;">Hanging indent should push second line right when wrapping.</div>
      <div style="text-indent:14px each-line;">Line A<br>Line B after br</div>
    </div>
    <div class="card">
      <div style="text-align:justify;text-align-last:right;font-size:7.8pt;">Justified paragraph whose final short line aligns right cleanly.</div>
      <div class="ell" style="width:125px;margin-top:3px;">Multi <strong>bold</strong> <span style="color:#be123c;">colored</span> overflow text</div>
      <div class="ell" dir="rtl" style="width:125px;font-family:'Noto Sans Arabic',sans-serif;">نص عربي طويل جداً لاختبار الحذف</div>
    </div>
    <div class="card">
      <div class="clamp2"><p>Block one line one.<br>Block one line two.</p><p>Block two should be clamped with ellipsis on line two.</p></div>
    </div>
  </div>

  <h2>5. Text Decoration (styles, thickness, offset, skip-ink, propagation) &amp; Text Shadow</h2>
  <div class="g2">
    <div class="card">
      <div class="dec-prop">gjpqy <b>bold phase</b> <span style="color:#059669;padding:0 6px;">padded</span> <span style="vertical-align:super;font-size:7pt;">sup</span></div>
      <div style="margin-top:5px;font-size:10pt;">
        <span style="text-decoration:underline dotted #1d4ed8 2px;text-decoration-skip-ink:none;">skip-none gypq</span> ·
        <span style="text-decoration:underline dashed #0f766e 1.5px;text-underline-offset:4px;">dashed gypq</span> ·
        <span style="text-decoration:overline line-through double #7c3aed from-font;">double</span>
      </div>
      <div style="margin-top:4px;">Base <span class="dec-sup">sup <b style="color:#be123c;">prop</b></span></div>
    </div>
    <div class="card">
      <div class="sh1">Text Shadow Parity</div>
      <div style="font-size:10pt;color:#be123c;text-shadow:0 1px 2px rgba(0,0,0,0.5);">Blurred soft shadow check</div>
    </div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-08-typography-bidi-lists',
      group: 'blink',
      name: 'Blink 08: Typography, ::first-line/letter, Ligatures, OpenType, BiDi & Lists',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-08-typography-bidi-lists</title><style>
  @page { size: A4; margin: 11mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", "Noto Sans Arabic", "Noto Sans Hebrew", "Noto Sans Devanagari", "Noto Sans Thai", "Noto Sans CJK Subset", sans-serif; font-size: 8.5pt; line-height: 1.42; color: #0f172a; margin: 0; }
  h2 { font-size: 8.5pt; margin: 7px 0 4px; padding: 2px 6px; background: #f1f5f9; border-left: 3px solid #be123c; }
  .g2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .g3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
  .card { border: 1px solid #cbd5e1; padding: 5px 7px; background: #fff; }
  .fl-combo::first-line { color: #1d4ed8; font-weight: 700; font-variant: small-caps; text-decoration: underline; }
  .fl-combo::first-letter { font-size: 20pt; color: #be123c; float: left; line-height: 0.9; padding-right: 4px; }
  .fl-inline::first-line { color: #0f766e; letter-spacing: 0.5px; }
  .fl-inline::first-letter { font-size: 16pt; color: #be123c; font-weight: 700; }
  .fl-nested::first-letter { font-size: 18pt; color: #7c3aed; font-weight: 700; }
  .styled-list { margin: 2px 0; padding-inline-start: 26px; }
  .styled-list li::marker { color: #be123c; font-weight: 700; font-size: 10pt; letter-spacing: 1px; }
  .custom-rtl-list { direction: rtl; margin: 2px 0; padding-inline-start: 26px; }
  .custom-rtl-list li::marker { content: "§ " counter(list-item) ") "; color: #1d4ed8; font-weight: 700; }
  .lig-box { font-size: 12pt; letter-spacing: 0; }
  .mono-num { font-family: "IBM Plex Sans", sans-serif; font-size: 9.5pt; }
</style></head><body>
  <h2>1. ::first-line + ::first-letter (Drop Cap, Punctuation, Child Span Override, Nested Block)</h2>
  <div class="g3">
    <div class="card">
      <p class="fl-combo" style="margin:0;">“Alpha” with <span style="color:#059669;font-style:italic;">child override</span> wrapping onto the second line to verify first-line boundaries.</p>
    </div>
    <div class="card">
      <p class="fl-inline" style="margin:0;"><span>“</span>Quoted non-floated first-letter with <span style="color:#0f172a;font-weight:700;">bold child</span> on line one and trailing line two.</p>
    </div>
    <div class="card">
      <div class="fl-nested"><p style="margin:0;">Nested block child paragraph testing div::first-letter propagation.</p></div>
    </div>
  </div>

  <h2>2. Lists, ::marker Typography, Inside/Outside RTL &amp; Counter Styles</h2>
  <div class="g3">
    <div class="card">
      <ol class="styled-list" start="3" reversed>
        <li>Reversed item A</li>
        <li value="10">Explicit value=10</li>
        <li style="list-style-position:inside;">Inside marker with wrapping text across two lines</li>
      </ol>
    </div>
    <div class="card">
      <ol style="margin:2px 0;padding-left:24px;list-style-type:lower-greek;"><li>Greek alpha</li><li>Greek beta</li></ol>
      <ol style="margin:2px 0;padding-left:24px;list-style-type:cjk-decimal;"><li>CJK one</li><li>CJK two</li></ol>
      <ol style="margin:2px 0;padding-left:24px;list-style-type:armenian;"><li>Armenian one</li></ol>
    </div>
    <div class="card">
      <ol class="custom-rtl-list">
        <li>العنصر الأول في القائمة</li>
        <li>العنصر الثاني (2026)</li>
      </ol>
    </div>
  </div>

  <h2>3. 3-Glyph Ligatures, font-variant, font-feature-settings, Synthesis &amp; font-stretch</h2>
  <div class="g2">
    <div class="card">
      <div class="lig-box">Liga on: office official waffle offline fi fl ff ffi ffl</div>
      <div class="lig-box" style="font-variant-ligatures:none;">Liga none: office official waffle offline fi fl ff ffi ffl</div>
      <div class="mono-num" style="font-variant-numeric:tabular-nums;">tnum: 11111.00 | 88888.00</div>
      <div class="mono-num" style="font-feature-settings:'tnum' 1,'zero' 1,'frac' 1;">ffs: 11111 0 1/2 3/4</div>
    </div>
    <div class="card">
      <div style="font-variant:small-caps;">Small-Caps Mixed Case 123 (i/İ)</div>
      <div style="font-variant-caps:all-small-caps;">ALL-SMALL-CAPS 2026</div>
      <div style="font-style:oblique 22deg;">Oblique +22deg slant test</div>
      <div style="font-style:oblique -12deg;font-stretch:condensed;">Oblique -12deg + condensed</div>
    </div>
  </div>

  <h2>4. BiDi UAX #9 (&lt;bdi&gt;, &lt;bdo&gt;, plaintext, &lt;br&gt; Reset, Brackets) &amp; Mixed RTL/CJK Justify + Hyphens</h2>
  <div class="g2">
    <div class="card">
      <div>User <bdi>إلياس</bdi>: 3 posts · <bdo dir="rtl">LTR-OVERRIDE (123)</bdo></div>
      <div style="unicode-bidi:plaintext;border:1px solid #e2e8f0;padding:2px 4px;margin-top:3px;">
        First LTR paragraph (alpha).<br>
        الفقرة الثانية بالعربية 【2026】 «اقتباس» (100%).<br>
        Third LTR line after br reset.
      </div>
    </div>
    <div class="card">
      <div style="text-align:justify;width:190px;border:1px solid #e2e8f0;padding:2px 4px;">
        日本語とالعربية印刷テキストの改行・出力テストです。
      </div>
      <div lang="en" style="width:76px;hyphens:auto;border:1px solid #0f766e;padding:2px 4px;margin-top:3px;">
        internationalization naïve café
      </div>
    </div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-09-css-cascade-values-colors',
      group: 'blink',
      name: 'Blink 09: @layer !important, Selectors L4, @property, Math, Colors & @container',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-09-css-cascade-values-colors</title><style>
  @page { size: A4; margin: 10mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.35; margin: 0; color: #0f172a; }
  h2 { font-size: 9.5pt; margin: 6pt 0 3pt 0; border-bottom: 0.75pt solid #cbd5e1; padding-bottom: 1.5pt; color: #334155; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6pt; margin-bottom: 4pt; }
  .box { border: 0.75pt solid #94a3b8; padding: 3pt 5pt; background: #f8fafc; }
  .chip { display: inline-block; padding: 2pt 5pt; margin: 1pt; border-radius: 2pt; color: #fff; font-weight: 700; font-size: 8pt; }

  /* 1. @layer ordering, sub-layers, unlayered override, !important layer inversion vs inline !important, revert & revert-layer */
  @layer reset, base, theme;
  @layer theme { .lay-norm { background: #16a34a; } .lay-imp { background: #f59e0b !important; } .lay-rl { background: #dc2626; background: revert-layer; } }
  @layer base { .lay-norm { background: #dc2626; } .lay-imp { background: #2563eb !important; } .lay-rl { background: #0d9488; } }
  .lay-unlay { background: #7c3aed; }
  @layer theme { .lay-unlay { background: #dc2626; } }
  .all-rev-wrap { color: #b91c1c; font-weight: 700; }
  /* Restore bundled font after all:revert because all:revert bypasses the parity harness's @layer font injection and triggers Chrome macOS ArialMT OS fallback (while still testing all:revert on background, border, padding, color, font-weight/size, line-height, display). */
  .all-rev-btn { background: #dc2626; border: 3px solid #dc2626; padding: 10px; all: revert; font-family: "IBM Plex Sans", sans-serif; }
  .all-unset-btn { background: #dc2626; border: 3px solid #dc2626; padding: 10px; all: unset; }

  /* 2. Selectors L4 + CSS Nesting */
  .sel-list > span { display: inline-block; padding: 1.5pt 4pt; margin: 1pt; background: #e2e8f0; font-size: 8pt; }
  .sel-list > :where(#fake, .hi) { background: #94a3b8; }
  .sel-list > span.hi { background: #2563eb; color: #fff; } /* beats :where() */
  .sel-list > :is(.a, #spec-b) { border: 1.5pt solid #dc2626; } /* specificity (1,0,0) */
  .sel-list > .a { border-color: #16a34a; } /* loses to :is(#spec-b) */
  .sel-list > :nth-child(2n+1 of .odd-hit) { outline: 1.5pt solid #7c3aed; }
  .sel-list > :not(.hi, span.skip) { font-style: italic; }
  .has-card { padding: 3pt 5pt; border: 1pt solid #cbd5e1; }
  .has-card:has(> .badge) { background: #dcfce7; border-color: #16a34a; }
  .attr-ci[data-k="Alpha" i] { background: #0284c7; }
  .attr-cs[data-k="Alpha" s] { background: #dc2626; }
  .nest-parent {
    color: #1d4ed8;
    & > .nest-child { font-weight: 700; }
    &__invalid { background: #dc2626; color: #fff; } /* MUST NOT match .nest-parent__invalid in Blink */
    [data-amp="a&b"] { background: #16a34a; color: #fff; }
  }

  /* 3. @property (absolutization + parse fallback), var() cycles/IACVT/quoted, math & L4 units */
  @property --typed-len { syntax: "<length>"; inherits: true; initial-value: 10px; }
  @property --typed-col { syntax: "<color>"; inherits: true; initial-value: #0f172a; }
  .prop-parent { font-size: 20px; --typed-len: 2em; --typed-col: #16a34a; --typed-col: 123px; }
  .prop-child { font-size: 10px; width: var(--typed-len); height: 14px; background: var(--typed-col); color: #fff; font-size: 8pt; }
  .var-quoted::after { content: " literal var(--typed-col)"; color: #334155; }
  .var-iacvt { background: #16a34a; background: var(--does-not-exist); padding: 2pt 4pt; border: 0.75pt solid #64748b; }
  .narrow-cb { width: 140px; border: 0.75pt solid #0f172a; padding: 2px; background: #fff; }
  .math-w { width: min(50%, 110px); height: 12px; background: #2563eb; margin-bottom: 2px; }
  .math-mi { margin-inline: min(25%, 60px); height: 12px; background: #7c3aed; margin-bottom: 2px; }
  .math-trig { width: calc(60px + 40px * sin(30deg)); height: 12px; background: #0d9488; margin-bottom: 2px; }
  .math-round { width: round(up, 53px, 20px); height: 12px; background: #ea580c; }
  .units-row > div { height: 10px; margin-bottom: 1.5px; background: #475569; }

  /* 4. Colors L4/L5: oklch + clamp, color-mix, relative colors, light-dark + color-scheme, currentColor inherit */
  .col-oklch-clamp { background: oklch(clamp(0.45, 0.62, 0.75) 0.19 250); }
  .col-mix-oklch { background: color-mix(in oklch, oklch(0.7 0.25 150) 60%, white); }
  .col-rel-p3 { background: color(from #2563eb display-p3 r g b); }
  .col-rel-oklch { background: oklch(from #2563eb calc(l + 0.12) c calc(h - 30)); }
  .col-dark-scheme { color-scheme: dark; background: light-dark(#e2e8f0, #1e293b); color: light-dark(#0f172a, #f8fafc); padding: 3pt 5pt; }
  .cc-parent { color: #dc2626; border: 2pt solid currentColor; padding: 2pt; }
  .cc-child { color: #16a34a; border-color: inherit; border-style: solid; border-width: 2pt; padding: 2pt; }
  .grad-oklch { height: 14px; background: linear-gradient(in oklch longer hue to right, #dc2626, #2563eb); }

  /* 5. @media L4 range + unknown feature, @supports, @container, @counter-style, display:contents */
  .mq-unknown { background: #16a34a; }
  @media (prefers-reduced-motion: reduce) { .mq-unknown { background: #dc2626; } }
  @media (hover: hover) { .mq-unknown { outline: 2pt solid #dc2626; } }
  @media (width >= 400px) and (width <= 1200px) { .mq-range { background: #2563eb; } }
  @supports selector(:has(> span)) and (display: grid !important) { .sup-ok { background: #16a34a; } }
  @supports not(display: bogus-xyz) { .sup-not { background: #0284c7; } }
  @supports (box-shadow: completely-invalid-xyz) { .sup-ok { background: #dc2626; } } /* MUST stay green */
  .cq-outer { container-type: size; width: 220px; height: 60px; font-size: 20px; border: 0.75pt solid #0f172a; padding: 3px; }
  .cq-inner { container-type: inline-size; width: 100%; }
  @container (width >= 10em) { .cq-target { background: #2563eb; color: #fff; } } /* 10em of 20px = 200px <= 220px */
  @container (height >= 50px) { .cq-target { border: 2pt solid #16a34a; } } /* skips inline-size to outer size container */
  @counter-style custom-arrow { system: cyclic; symbols: "»" "›"; suffix: " "; }
  ul.cs-list { list-style-type: custom-arrow; margin: 2pt 0; padding-left: 16pt; }
  .dc-wrap { display: contents; color: #dc2626; font-weight: 700; }
  .dc-wrap::before { content: "[B]"; color: #2563eb; }
  .dc-wrap::after { content: "[A]"; color: #16a34a; }
</style></head><body>
  <h2>1. @layer Priority, !important Inversion vs Inline, revert &amp; revert-layer</h2>
  <div class="box">
    <span class="chip lay-norm">Layer theme&gt;base</span>
    <span class="chip lay-unlay">Unlayered&gt;layer</span>
    <span class="chip lay-imp" style="background:#dc2626 !important;">@layer base !imp &gt; inline !imp</span>
    <span class="chip lay-rl">revert-layer -&gt; base teal</span>
    <span class="all-rev-wrap"><button class="all-rev-btn">all:revert</button> <button class="all-unset-btn">all:unset</button></span>
  </div>

  <h2>2. Selectors L4 (:is/:where/:not/:has/:nth-child of S/[i/s]) &amp; CSS Nesting</h2>
  <div class="grid2">
    <div class="box sel-list">
      <span class="hi odd-hit">1:hi+odd</span><span class="a odd-hit">2:a+odd</span><span class="skip">3:skip</span><span class="odd-hit">4:odd3</span>
      <span class="chip attr-ci" data-k="alpha">ci</span><span class="chip attr-cs" data-k="alpha">cs</span>
    </div>
    <div class="box">
      <div class="has-card"><span class="badge">Has badge</span></div>
      <div class="nest-parent"><span class="nest-child">Nested</span> <span data-amp="a&amp;b">amp-attr</span></div>
      <div class="nest-parent__invalid">Must NOT match &amp;__invalid</div>
    </div>
  </div>

  <h2>3. @property Absolutization, var() IACVT/Quotes, Math &amp; L4 Units</h2>
  <div class="grid2">
    <div class="box">
      <div class="prop-parent"><div class="prop-child">40px+green</div></div>
      <div class="var-quoted">Quoted:</div>
      <div class="var-iacvt">IACVT unset bg</div>
    </div>
    <div class="box">
      <div class="narrow-cb"><div class="math-w"></div><div class="math-mi"></div><div class="math-trig"></div><div class="math-round"></div></div>
      <div class="units-row"><div style="width:12ch"></div><div style="width:12ex"></div><div style="width:10cap"></div><div style="width:15svw"></div><div style="width:15dvw"></div></div>
    </div>
  </div>

  <h2>4. Colors L4/L5, color-scheme + light-dark(), currentColor Inherit &amp; OKLCH Gradient</h2>
  <div class="grid2">
    <div class="box">
      <span class="chip col-oklch-clamp">oklch(clamp)</span>
      <span class="chip col-mix-oklch">color-mix</span>
      <span class="chip col-rel-p3">from-&gt;p3</span>
      <span class="chip col-rel-oklch">rel-oklch</span>
      <div class="col-dark-scheme" style="margin-top:3pt;">color-scheme:dark + light-dark()</div>
    </div>
    <div class="box">
      <div class="cc-parent">Red parent <div class="cc-child">Green border via inherited currentColor</div></div>
      <div class="grad-oklch" style="margin-top:3pt;"></div>
    </div>
  </div>

  <h2>5. @media L4, @supports, @container, @counter-style &amp; display:contents</h2>
  <div class="grid2">
    <div class="box">
      <span class="chip mq-unknown">MQ unknown=false</span>
      <span class="chip mq-range">MQ range</span>
      <span class="chip sup-ok">@supports ok</span>
      <span class="chip sup-not">@supports not()</span>
      <ul class="cs-list"><li>Custom counter 1</li><li>Custom counter 2</li></ul>
    </div>
    <div class="box">
      <div class="cq-outer"><div class="cq-inner"><div class="cq-target" style="padding:2pt;">CQ 10em + outer height</div></div></div>
      <div style="margin-top:3pt;border:0.5pt dashed #94a3b8;padding:2pt;"><div class="dc-wrap">Direct red bold text in display:contents</div></div>
    </div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-10-html5-forms-ua',
      group: 'blink',
      name: 'Blink 10: HTML5 Forms, meter/progress, details, Legacy Attrs & Parser Quirks',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-10-html5-forms-ua</title><style>
  @page { size: A4; margin: 10mm; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; margin: 0; color: #0f172a; }
  h2 { font-size: 9.5pt; margin: 7pt 0 3pt 0; border-bottom: 0.75pt solid #cbd5e1; padding-bottom: 1.5pt; color: #334155; }
  .row { display: flex; gap: 8pt; align-items: flex-start; margin-bottom: 5pt; }
  .col { flex: 1; }
  input:required { outline: 1pt solid #dc2626; }
  input:optional { outline: 1pt solid #94a3b8; }
  input:disabled { opacity: 0.65; }
  input:checked { accent-color: #16a34a; }
  input:read-only { background-color: #fef3c7; }
  template { display: inline-block; width: 20px; height: 10px; background: #dc2626; }
  template:empty { background: #16a34a; } /* Blink: template has inert fragment so :empty is TRUE */
  .tpl-host:has(.inside-tpl) { border: 2pt solid #dc2626; } /* Blink: MUST NOT match */
  summary.no-marker { list-style: none; }
  .accent-box { accent-color: #9333ea; }
</style></head><body>
  <h2>1. HTML5 Form Controls, Bare &lt;input&gt;, States &amp; accent-color</h2>
  <div class="row">
    <div class="col">
      <fieldset>
        <legend>Profile Controls</legend>
        <div style="margin-bottom:3pt;"><input value="Bare input (no type)"> <input type="text" placeholder="Placeholder" required></div>
        <div style="margin-bottom:3pt;"><input type="password" value="secret" readonly> <input type="button"> <input type="submit"> <button>Std Button</button></div>
        <div class="accent-box" style="margin-bottom:3pt;">
          <input type="checkbox" checked> <input type="checkbox">
          <input type="radio" name="r" checked> <input type="radio" name="r">
          <input type="range" min="0" max="100" step="25" value="62">
          <input type="color" value="#0ea5e9">
        </div>
        <div>
          <select><optgroup label="Group A"><option selected>First</option><option selected>Last Wins</option></optgroup></select>
          <select size="3"><optgroup label="Sizes"><option>Small</option><option selected>Medium</option><option>Large</option></optgroup></select>
          <textarea rows="2" cols="14">Line 1
Line 2</textarea>
        </div>
      </fieldset>
    </div>
    <div class="col">
      <fieldset disabled>
        <legend>Disabled Fieldset (<input type="checkbox" checked> legend stays enabled)</legend>
        <input type="text" value="Disabled via fieldset">
        <button>Disabled btn</button>
      </fieldset>
      <div style="margin-top:4pt;">
        <div>Progress det: <progress value="65" max="100" style="accent-color:#0d9488;"></progress> Indet: <progress></progress></div>
        <div>Meter high-opt (opt=80, val=85 green / 50 yellow / 20 red):
          <meter min="0" max="100" low="30" high="70" optimum="80" value="85"></meter>
          <meter min="0" max="100" low="30" high="70" optimum="80" value="50"></meter>
          <meter min="0" max="100" low="30" high="70" optimum="80" value="20"></meter>
        </div>
      </div>
    </div>
  </div>

  <h2>2. &lt;details&gt;/&lt;summary&gt;, &lt;dl&gt;, &lt;ol start reversed&gt;, &lt;hr&gt;, &lt;blockquote&gt; &amp; Legacy Presentational</h2>
  <div class="row">
    <div class="col">
      <details><p>Hidden body when closed (no explicit summary -&gt; Blink shows "Details")</p></details>
      <details open><p>Body before summary in source</p><summary class="no-marker">Summary slotted first (list-style:none)</summary></details>
      <dl><dt>Term A</dt><dd>Definition A (40px inline-start)</dd></dl>
    </div>
    <div class="col">
      <ol start="5" reversed><li>Five</li><li>Four</li><li value="10">Ten</li><li>Nine</li></ol>
      <ul type="square"><li>Legacy ul type=square</li></ul>
      <blockquote style="background:#f8fafc;">Unstyled blockquote</blockquote>
      <hr size="4" noshade width="80%" align="left">
      <hr style="color:#dc2626;">
      <!-- IBM Plex Mono avoids Chrome macOS Menlo-Regular OS fallback (tested separately in css_test.blood) -->
      <p><font color="#2563eb" size="4" face="IBM Plex Mono">Legacy font tag</font></p>
    </div>
  </div>

  <h2>3. HTML5 Parser Quirks (Foster Text, &lt;template&gt;, &lt;p&gt; Auto-Close, Implicit &lt;tbody&gt;/&lt;colgroup&gt;, &lt;svg&gt; foreignObject)</h2>
  <div class="row">
    <div class="col">
      <table border="1" cellpadding="3" cellspacing="0" bgcolor="#f8fafc">
        Fostered text before table
        <col style="background:#dbeafe;"><col>
        <tr><td>Implicit tbody C1</td><td>C2</td></tr>
      </table>
      <p>Para before center<center>Center closes p</center></p>
      <p><b>Bold across</p><p>second para via AFE</b></p>
    </div>
    <div class="col tpl-host">
      <div>Template empty check (green=pass): <template><span class="inside-tpl">Inert</span></template></div>
      <![CDATA[Bogus comment in HTML - must be invisible]]>
      <svg width="160" height="44" viewbox="0 0 160 44" style="border:0.75pt solid #64748b;">
        <foreignObject x="4" y="4" width="152" height="36">
          <div xmlns="http://www.w3.org/1999/xhtml" style="font-size:8pt;">SVG FO line 1<br>FO line 2</div>
        </foreignObject>
      </svg>
    </div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-11-pos-stacking-clip',
      group: 'blink',
      name: 'Blink 11: Positioning, Fixed-CB, Appendix E Stacking, clip-path & Outline',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-11-pos-stacking-clip</title><style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.35; margin: 0; color: #0f172a; }
  h2 { font-size: 9.5pt; margin: 8pt 0 4pt; border-bottom: 0.75pt solid #cbd5e1; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10pt; margin-bottom: 8pt; }
  .box { position: relative; border: 1pt solid #334155; background: #f8fafc; padding: 6pt; min-height: 74pt; }
  .fixed-hdr { position: fixed; top: 0; right: 0; background: #1d4ed8; color: #fff; padding: 2pt 6pt; font-size: 8pt; }
  .pseudo-z { position: relative; background: #fef08a; padding: 6pt; z-index: 0; }
  .pseudo-z::before { content: "BG-Z-1"; position: absolute; inset: 2pt; z-index: -1; background: #dc2626; color: #fff; }
  .pseudo-z::after { content: "FG-Z9"; position: absolute; right: 4pt; top: 2pt; z-index: 9; background: #0f766e; color: #fff; padding: 1pt 4pt; }
</style></head><body>
  <!-- Early-DOM fixed with z-index:auto vs later z-index:0 SC -->
  <div class="fixed-hdr">FIXED-AUTO-Z</div>
  <div style="position:relative;z-index:0;background:#fde68a;padding:3pt 6pt;text-align:right;margin-bottom:6pt;">LATER-Z0-SC (must paint ABOVE early fixed in Blink)</div>

  <h2>1. Fixed-CB Traps (contain: layout, contain: paint, will-change: transform, transform)</h2>
  <div class="grid2">
    <div style="contain:layout;border:1pt solid #0f172a;height:52pt;background:#f1f5f9;padding:4pt;">
      contain:layout
      <div style="position:fixed;right:4pt;bottom:4pt;background:#be123c;color:#fff;padding:2pt 5pt;">FIX-IN-CONTAIN</div>
    </div>
    <div style="will-change:transform;border:1pt solid #0f172a;height:52pt;background:#f1f5f9;padding:4pt;">
      will-change:transform
      <div style="position:fixed;right:4pt;bottom:4pt;background:#0284c7;color:#fff;padding:2pt 5pt;">FIX-IN-WC</div>
    </div>
  </div>

  <h2>2. Abspos static_x shrink-to-fit, aspect-ratio, place-self &amp; Pseudo/Inline z-index</h2>
  <div class="grid2">
    <div class="box">
      <div style="display:inline-block;width:90pt;background:#dbeafe;">Prefix 90pt</div><!--
      --><div style="position:absolute;background:#fecaca;border:0.75pt solid #b91c1c;">Auto-width static_x wrapping test inside remaining CB width</div>
      <div style="position:absolute;top:38pt;bottom:4pt;left:6pt;aspect-ratio:2/1;background:#10b981;color:#fff;font-size:7.5pt;">AR 2:1</div>
      <div style="position:absolute;inset:0;place-self:end center;width:68pt;height:18pt;background:#7c3aed;color:#fff;text-align:center;">place-self</div>
    </div>
    <div class="box">
      <div class="pseudo-z" style="margin-bottom:6pt;">Pseudo ::before z:-1 &amp; ::after z:9</div>
      <div>
        <span style="position:relative;z-index:5;background:#bbf7d0;padding:2pt 6pt;">INLINE-Z5</span>
        <span style="position:relative;left:-18pt;z-index:1;background:#fca5a5;padding:2pt 6pt;">INLINE-Z1</span>
      </div>
    </div>
  </div>

  <h2>3. Appendix E Paint Order &amp; Stacking Context Triggers (isolation, blend, opacity, clip-path)</h2>
  <div class="grid2">
    <div class="box" style="isolation:isolate;">
      <div style="float:left;width:65pt;height:40pt;background:#93c5fd;">FLOAT</div>
      <div style="margin-left:30pt;background:#fde68a;border:1pt solid #d97706;padding:4pt;">Block bg behind float; inline text above float</div>
      <div style="position:relative;z-index:-1;margin-top:-20pt;background:#be123c;color:#fff;padding:4pt;">Z:-1 INSIDE ISOLATE</div>
    </div>
    <div class="box" style="display:flex;gap:8pt;align-items:center;">
      <div style="width:52pt;height:52pt;background:#1d4ed8;border-radius:14pt;overflow:hidden;border:3pt solid #0f172a;outline:2pt dashed #be123c;outline-offset:3pt;">
        <div style="width:70pt;height:70pt;background:#f59e0b;margin:-6pt;">CLIP</div>
      </div>
      <div style="width:54pt;height:54pt;background:#0f766e;clip-path:polygon(50% 0%,100% 50%,50% 100%,0% 50%);"></div>
      <div style="width:54pt;height:54pt;background:#be123c;clip-path:inset(6pt 4pt round 12pt);color:#fff;padding:10pt;font-size:7.5pt;">INSET</div>
      <div style="width:54pt;height:54pt;background:#7c3aed;clip-path:path('M 4 27 L 27 4 L 50 27 L 27 50 Z');"></div>
    </div>
  </div>

  <h2>4. Tall Abspos Fragmentation Across Pages</h2>
  <div style="position:relative;height:660pt;border:1pt dashed #94a3b8;padding:6pt;">
    In-flow tall container forcing page 2 (fixed header repeats on page 2)
    <div style="position:absolute;top:520pt;left:20pt;width:220pt;background:#eff6ff;border:1.5pt solid #1d4ed8;padding:8pt;">
      <strong>Fragmenting Abspos</strong>
      <p>Line 1 across page boundary.</p><p>Line 2 across page boundary.</p>
      <p>Line 3 across page boundary.</p><p>Line 4 across page boundary.</p>
      <p>Line 5 across page boundary.</p><p>Line 6 across page boundary.</p>
      <p>Line 7 across page boundary.</p><p>Line 8 across page boundary.</p>
    </div>
  </div>
</body></html>`,
    },
    {
      id: 'blink-12-paint-transforms-svg',
      group: 'blink',
      name: 'Blink 12: Paint, Filters, 3D Transforms, Gradients, Replaced Media & SVG',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-12-paint-transforms-svg</title><style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; margin: 0; color: #0f172a; }
  h2 { font-size: 9pt; margin: 7pt 0 4pt; border-bottom: 0.75pt solid #cbd5e1; }
  .row { display: flex; gap: 8pt; align-items: center; margin-bottom: 6pt; }
  .tile { flex: 1; height: 42pt; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 8pt; }
  svg .css-styled { stroke: #be123c; stroke-width: 2.5; stroke-dasharray: 5 3; stroke-linecap: round; stroke-linejoin: round; }
</style></head><body>
  <h2>1. Bevel Borders, Border-Image, Inset+Multi Box-Shadow &amp; background-clip: text</h2>
  <div class="row">
    <div class="tile" style="border:6pt groove #3b82f6;background:#eff6ff;">groove</div>
    <div class="tile" style="border:6pt ridge #10b981;background:#ecfdf5;">ridge</div>
    <div class="tile" style="border:6pt inset #f59e0b;background:#fffbeb;">inset</div>
    <div class="tile" style="border:6pt solid transparent;border-image:linear-gradient(45deg,#be123c,#1d4ed8) 1;background:#f8fafc;">border-image</div>
    <div class="tile" style="border-radius:10pt;background:#fff;box-shadow:inset 4pt 4pt 8pt rgba(15,23,42,.35),0 4pt 10pt 2pt rgba(190,18,60,.35);">inset+outset</div>
  </div>
  <div class="row">
    <div style="font-size:20pt;font-weight:800;background:linear-gradient(90deg,#be123c,#1d4ed8,#0f766e);-webkit-background-clip:text;background-clip:text;color:transparent;text-decoration:underline;">CLIP-TEXT GRADIENT</div>
    <div style="flex:1;height:36pt;border:1pt solid #94a3b8;background:radial-gradient(circle at 30% 30%,#fde047,#be123c 60%,#0f172a);border-radius:6pt;"></div>
    <div style="flex:1;height:36pt;border:1pt solid #94a3b8;background:conic-gradient(from 45deg,#be123c,#f59e0b,#10b981,#1d4ed8,#be123c);border-radius:6pt;"></div>
    <div style="flex:1;height:36pt;border:1pt solid #94a3b8;background:linear-gradient(in hsl longer hue to right,#ef4444,#ef4444);border-radius:6pt;"></div>
  </div>

  <h2>2. Transforms (origin, skew, % translate, inline ignored, 3D perspective), Blend &amp; Filters</h2>
  <div class="row" style="padding:8pt 4pt;background:#f8fafc;border:0.75pt solid #cbd5e1;">
    <div style="width:68pt;height:32pt;background:#1d4ed8;color:#fff;padding:4pt;transform-origin:0 0;transform:translate(10%,15%) rotate(8deg) skewX(-12deg);">chained+%</div>
    <div style="width:68pt;height:32pt;background:#0f766e;color:#fff;padding:4pt;transform:perspective(220px) rotateY(38deg);">3D persp</div>
    <div style="padding:4pt;"><span style="background:#fde68a;transform:rotate(25deg);padding:2pt 4pt;">INLINE-NO-ROT</span></div>
    <div style="position:relative;width:68pt;height:36pt;background:#fde047;isolation:isolate;">
      <div style="position:absolute;inset:6pt;background:#2563eb;mix-blend-mode:multiply;"></div>
    </div>
    <div style="width:68pt;height:32pt;background:#be123c;color:#fff;padding:4pt;filter:drop-shadow(4px 4px 3px #0f172a) hue-rotate(90deg);">filter-box</div>
    <div style="width:68pt;height:32pt;background:#1d4ed8;color:#fff;padding:4pt;filter:blur(2px);">blur(2px)</div>
  </div>

  <h2>3. Replaced &lt;img&gt; object-fit / object-position / aspect-ratio + CSS Filter on Raster</h2>
  <div class="row">
    
    <div style="width:74pt;height:44pt;border:1pt solid #0f172a;background:#f1f5f9;"><img src="${SAMPLE_JPEG_DATA_URI}" style="width:100%;height:100%;object-fit:cover;object-position:80% 20%;"></div>
    <div style="width:74pt;height:44pt;border:1pt solid #0f172a;background:#f1f5f9;"><img src="${SAMPLE_JPEG_DATA_URI}" style="width:100%;height:100%;object-fit:contain;object-position:left bottom;"></div>
    <div style="width:74pt;height:44pt;border:1pt solid #0f172a;background:#f1f5f9;"><img src="${SAMPLE_JPEG_DATA_URI}" style="width:100%;height:100%;object-fit:scale-down;filter:grayscale(100%) drop-shadow(3px 3px 2px #0f172a);"></div>
    <div style="width:74pt;border:1pt solid #0f172a;"><img src="${SAMPLE_JPEG_DATA_URI}" style="width:100%;aspect-ratio:16/9;object-fit:cover;"></div>
  </div>

  <h2>4. Advanced Inline SVG (defs, use, clipPath, mask lum/alpha, pattern, marker, gradients, tspan, filter, currentColor)</h2>
  <div style="color:#7c3aed;border:1pt solid #cbd5e1;padding:6pt;background:#fff;">
    <svg xmlns="http://www.w3.org/2000/svg" width="500" height="190" viewBox="0 0 500 190">
      <defs>
        <linearGradient id="lg1" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#be123c"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient>
        <linearGradient id="lg-ref" x1="0" y1="0" x2="30" y2="0" gradientUnits="userSpaceOnUse" spreadMethod="reflect"><stop offset="0%" stop-color="#0f766e"/><stop offset="100%" stop-color="#fde047"/></linearGradient>
        <radialGradient id="rg1" cx="35%" cy="35%" r="65%"><stop offset="0%" stop-color="#ffffff"/><stop offset="100%" stop-color="#2563eb"/></radialGradient>
        <pattern id="pat1" width="12" height="12" patternUnits="userSpaceOnUse"><rect width="12" height="12" fill="#fef3c7"/><circle cx="6" cy="6" r="3" fill="#d97706"/></pattern>
        <clipPath id="cp-obb" clipPathUnits="objectBoundingBox"><circle cx="0.5" cy="0.5" r="0.45"/></clipPath>
        <mask id="m-lum"><rect x="0" y="0" width="80" height="60" fill="white"/><circle cx="40" cy="30" r="18" fill="#444"/></mask>
        <mask id="m-alp" style="mask-type:alpha"><rect x="0" y="0" width="80" height="60" fill="black" fill-opacity="0.5"/></mask>
        <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#0f172a"/></marker>
        <filter id="f-blur"><feGaussianBlur stdDeviation="2"/></filter>
        <symbol id="star" viewBox="0 0 24 24"><polygon points="12,2 15,9 22,9 16,14 18,21 12,17 6,21 8,14 2,9 9,9" fill="currentColor"/></symbol>
      </defs>
      <rect x="10" y="10" width="75" height="55" fill="url(#lg-ref)" clip-path="url(#cp-obb)"/>
      <circle cx="130" cy="38" r="28" fill="url(#rg1)" class="css-styled"/>
      <rect x="180" y="10" width="75" height="55" fill="url(#pat1)" stroke="#0f172a"/>
      <g transform="translate(270,10)" mask="url(#m-lum)"><rect width="75" height="55" fill="#be123c"/></g>
      <g transform="translate(360,10)" mask="url(#m-alp)"><rect width="75" height="55" fill="#1d4ed8"/></g>
      <use href="#star" x="450" y="14" width="38" height="38"/>
      <path d="M 15 105 L 140 105 L 190 85" fill="none" stroke="#0f172a" stroke-width="2" marker-start="url(#arr)" marker-mid="url(#arr)" marker-end="url(#arr)"/>
      <rect x="220" y="80" width="60" height="36" fill="#10b981" filter="url(#f-blur)"/>
      <text x="15" y="155" font-family="IBM Plex Sans" font-size="16" font-weight="700" fill="url(#lg1)">GRAD-TEXT <tspan fill="#0f172a" dy="-4">outer <tspan fill="#be123c" dy="8">nested-tspan</tspan></tspan></text>
      <text x="380" y="155" text-anchor="middle" dominant-baseline="central" font-size="12" fill="currentColor">currentColor+central</text>
    </svg>
  </div>
</body></html>`,
    },
    {
      id: 'blink-13-paged-multicol',
      group: 'blink',
      name: 'Blink 13: Paged Media, Named Pages, Orphans/Widows & Multi-Column Deep',
      html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>blink-13-paged-multicol</title><style>
  @page { size: A4; margin: 16mm 14mm; }
  @page :left { margin-left: 22mm; margin-right: 12mm; }
  @page :right { margin-left: 12mm; margin-right: 22mm; }
  @page wide { size: A4 landscape; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.4; margin: 0; color: #0f172a; }
  h2 { font-size: 10pt; margin: 8pt 0 4pt; border-bottom: 1pt solid #94a3b8; }
  .mc-zero { column-count: 3; column-gap: 0; column-rule: 1pt solid #cbd5e1; border: 1pt solid #334155; padding: 6pt; margin-bottom: 10pt; }
  .mc-auto { column-count: 2; column-gap: 14pt; column-rule: 1.5pt dashed #be123c; column-fill: auto; height: 95pt; border: 1pt solid #be123c; padding: 6pt; margin-bottom: 14pt; }
  .mc-rich { column-count: 2; column-gap: 16pt; column-rule: 1pt solid #94a3b8; border: 1pt solid #1d4ed8; padding: 8pt; }
  .spanner { column-span: all; background: #1e293b; color: #fff; padding: 4pt 8pt; margin: 6pt 0; font-weight: 700; }
  .ow-p { orphans: 3; widows: 3; background: #f8fafc; border-left: 3pt solid #0f766e; padding: 4pt 8pt; }
  table.mc-tbl { width: 100%; border-collapse: collapse; font-size: 8pt; }
  table.mc-tbl th, table.mc-tbl td { border: 0.5pt solid #64748b; padding: 2pt 4pt; }
  table.mc-tbl thead { background: #e2e8f0; }
  .landscape-sec { page: wide; }
</style></head><body>
  <!-- overflow-x: hidden must NOT trigger print shrink-to-fit -->
  <div style="overflow-x:hidden;border:1pt solid #0f766e;padding:4pt;margin-bottom:8pt;">
    <div style="width:900pt;background:#ccfbf1;">Wide inner child clipped by overflow-x:hidden (must NOT shrink page)</div>
  </div>

  <h2>1. Multicol column-gap: 0 + Direct &amp; Nested column-span: all</h2>
  <div class="mc-zero">
    <p style="margin:0 0 4pt;">Col block A with zero column-gap testing gap=0 vs hardcoded 12pt.</p>
    <div class="spanner">Direct column-span: all</div>
    <section>
      <p style="margin:0 0 4pt;">Wrapped paragraph before nested spanner.</p>
      <div class="spanner">Nested column-span: all (inside &lt;section&gt;)</div>
      <p style="margin:0;">Wrapped paragraph after nested spanner with break-before:column next.</p>
      <p style="margin:4pt 0 0;break-before:column;background:#fef08a;">Forced column break item.</p>
    </section>
  </div>

  <h2>2. column-fill: auto Fixed Height (Overflow Columns)</h2>
  <div class="mc-auto">
    <p style="margin:0 0 4pt;">Item 1 filling column 1 sequentially.</p>
    <p style="margin:0 0 4pt;">Item 2 filling column 1 sequentially.</p>
    <p style="margin:0 0 4pt;">Item 3 spilling into column 2.</p>
    <p style="margin:0 0 4pt;">Item 4 spilling into column 2.</p>
    <p style="margin:0 0 4pt;">Item 5 overflowing into column 3 (inline overflow column in Blink).</p>
    <p style="margin:0;">Item 6 overflowing into column 3.</p>
  </div>

  <h2>3. Floats, Tables, Orphans/Widows &amp; Page Breaks Inside Multicol</h2>
  <div class="mc-rich">
    <div style="float:right;width:64pt;height:42pt;background:#fecaca;border:1pt solid #dc2626;margin:0 0 4pt 6pt;padding:2pt;font-size:7.5pt;">FLOAT-R</div>
    <p class="ow-p" style="margin:0 0 6pt;">
      Text wrapping around a right float inside column 1. Line two continues wrapping around the float box cleanly.
      Line three clears below the float box. Line four tests orphans:3 and widows:3 balancing across columns and pages.
      Line five continues the paragraph for fragmentation parity against Chromium Blink ColumnLayoutAlgorithm.
      Line six concludes the paragraph.
    </p>
    <table class="mc-tbl">
      <thead><tr><th>Row</th><th>Metric</th></tr></thead>
      <tbody>
        <tr><td>1</td><td>Alpha</td></tr><tr><td>2</td><td>Beta</td></tr><tr><td>3</td><td>Gamma</td></tr>
        <tr><td>4</td><td>Delta</td></tr><tr><td>5</td><td>Epsilon</td></tr><tr><td>6</td><td>Zeta</td></tr>
        <tr><td>7</td><td>Eta</td></tr><tr><td>8</td><td>Theta</td></tr><tr><td>9</td><td>Iota</td></tr>
        <tr><td>10</td><td>Kappa</td></tr><tr><td>11</td><td>Lambda</td></tr><tr><td>12</td><td>Mu</td></tr>
      </tbody>
    </table>
    <div style="break-before:page;background:#dbeafe;padding:6pt;margin-top:6pt;">Forced break-before:page INSIDE multicol (must start on page 2)</div>
    <p style="margin:4pt 0;">Continuation text on page 2 with :left page margins.</p>
  </div>

  <div class="landscape-sec">
    <h2>4. Named Page (page: wide -> A4 landscape)</h2>
    <p>This section switches to A4 landscape via <code>@page wide { size: A4 landscape; }</code>.</p>
  </div>
</body></html>`,
    },
    {
      id: 'blink-14-v180-regressions',
      group: 'micro',
      name: 'Blink v1.8.0 Regressions: Table %/Grandchildren, Cascade, Paint, SVG & Named Pages',
      pageSize: 'A4',
      landscape: false,
      html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
  @page { size: A4 portrait; margin: 12mm; }
  @page wide { size: A4 landscape; margin: 12mm; }
  @property --reg-c { syntax: "<color>"; inherits: true; initial-value: #0000ff; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.3; color: #0f172a; }
  h1 { margin: 0 0 6pt; font-size: 13pt; border-bottom: 1.5pt solid #0f172a; padding-bottom: 3pt; }
  h2 { margin: 10pt 0 4pt; font-size: 9.5pt; color: #1d4ed8; }
  .tbl-pct { width: 100%; border-collapse: collapse; margin-bottom: 6pt; }
  .tbl-pct td { padding: 0; border: 1pt solid #334155; vertical-align: top; }
  .casc-row { display: flex; gap: 6pt; flex-wrap: wrap; margin-bottom: 6pt; }
  .casc-box { padding: 3pt 6pt; border: 0.75pt solid #94a3b8; }
  .c-ff { font: 10pt "IBM Plex Mono", monospace; font-family: "IBM Plex Sans", sans-serif; }
  .c-iacvt { font: var(--missing-reg180); font-family: "IBM Plex Mono", monospace; }
  .c-dark { all: initial; font-family: "IBM Plex Sans", sans-serif; font-size: 8.5pt; padding: 3pt 6pt; border: 0.75pt solid #334155; color-scheme: dark; background-color: light-dark(#ffffff, #1e293b); color: light-dark(#0f172a, #f8fafc); }
  .c-prop { --reg-c: #15803d; }
  .c-prop::before { content: "INHERITED-OK "; --reg-c: not-a-color; color: var(--reg-c); font-weight: 700; }
  .after-box { border: 1pt solid #111827; margin-bottom: 5pt; width: 180pt; }
  .after-kid { height: 18pt; margin-bottom: 18pt; background: #fde68a; }
  .after-mt::after { content: ""; display: flow-root; height: 10pt; margin-top: 18pt; background: #60a5fa; }
  .after-zero::after { content: ""; display: table; margin-top: 0; }
  .paint-row { display: flex; gap: 10pt; align-items: center; margin-bottom: 8pt; }
  .wide-sec { page: wide; }
</style></head><body>
  <h1>Blink v1.8.0 Regression Parity Matrix</h1>

  <h2>1. Table Cell % Height (Siblings, Grandchildren, overflow:hidden Clamp)</h2>
  <table class="tbl-pct"><tr>
    <td style="height:80pt;width:33%;"><div style="height:50%;background:#dbeafe;padding:2pt;">Top 50%</div><div style="height:18pt;background:#fde68a;padding:2pt;">Sibling</div></td>
    <td style="height:80pt;width:34%;"><div style="height:100%;background:#f1f5f9;"><div style="height:50%;background:#bbf7d0;padding:2pt;">Grandchild 50%</div><div style="height:12pt;background:#fecaca;padding:0 2pt;">After</div></div></td>
    <td style="height:80pt;width:33%;"><div style="height:25%;overflow:hidden;background:#e9d5ff;padding:2pt;"><div style="height:55pt;">Clipped tall content</div></div><div style="height:16pt;background:#fed7aa;padding:2pt;">After Clip</div></td>
  </tr></table>

  <h2>2. HTML Table active_fmt Boundary &amp; CSS Cascade (font, IACVT, all:initial + color-scheme, @property)</h2>
  <table style="border-collapse:collapse;margin-bottom:4pt;"><tr><td style="border:0.5pt solid #cbd5e1;padding:2pt 5pt;"><b>Unclosed bold cell</td><td style="border:0.5pt solid #cbd5e1;padding:2pt 5pt;">Sibling cell</td></tr></table>
  <p style="margin:0 0 5pt;">Following paragraph stays regular weight (no leaked bold).</p>
  <div class="casc-row">
    <div class="casc-box c-ff">font + font-family</div>
    <div class="casc-box c-iacvt">IACVT font fallback</div>
    <div class="c-dark">all:initial + color-scheme:dark</div>
    <div class="casc-box c-prop">pseudo fallback</div>
    <div class="casc-box"><font face="IBM Plex Mono">font face attr</font></div>
  </div>

  <h2>3. ::after Clearance Margin Collapse &amp; Multicol Table Border-Spacing + Captions</h2>
  <div style="display:flex;gap:14pt;align-items:flex-start;margin-bottom:6pt;">
    <div>
      <div class="after-box after-mt"><div class="after-kid">flow-root mt:18pt</div></div>
      <div class="after-box after-zero"><div class="after-kid">table mt:0 clearfix</div></div>
    </div>
    <div style="column-count:2;column-gap:10pt;column-fill:auto;width:220pt;height:75pt;border:0.75pt solid #94a3b8;">
      <table style="width:100%;border-collapse:separate;border-spacing:0 15pt;">
        <colgroup><col style="background:#fee2e2;"></colgroup>
        <tbody>
          <tr><td style="height:20pt;padding:0 3pt;">Row 1</td></tr>
          <tr><td style="height:20pt;padding:0 3pt;">Row 2</td></tr>
          <tr><td style="height:20pt;padding:0 3pt;">Row 3</td></tr>
          <tr><td style="height:20pt;padding:0 3pt;">Row 4</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <h2>4. Paint &amp; SVG: Translucent Rounded Box, border-image, feGaussianBlur, Repeating Gradient, object-fit, Shadows, ClipText &amp; foreignObject</h2>
  <div class="paint-row">
    <div style="width:68pt;height:36pt;border-radius:9pt;background:rgba(255,0,0,0.5);border:4pt solid rgba(0,0,255,0.5);"></div>
    <div style="width:68pt;height:36pt;border:6pt solid transparent;border-image:linear-gradient(90deg,#ef4444,#2563eb) 1;"></div>
    <svg width="86" height="44"><defs><filter id="regb"><feGaussianBlur stdDeviation="2.5"/></filter></defs><rect x="10" y="9" width="48" height="22" fill="#ef4444" filter="url(#regb)"/></svg>
    <svg width="140" height="24"><defs><linearGradient id="regrg" x1="0" y1="0" x2="35" y2="0" gradientUnits="userSpaceOnUse" spreadMethod="repeat"><stop offset="0" stop-color="#ef4444"/><stop offset="1" stop-color="#2563eb"/></linearGradient></defs><rect x="0" y="0" width="140" height="24" fill="url(#regrg)"/></svg>
  </div>
  <div class="paint-row">
    <div style="width:52pt;height:28pt;background:#16a34a;"><img src="${SAMPLE_JPEG_DATA_URI}" style="display:block;width:52pt;height:28pt;object-fit:contain;"></div>
    <div style="width:52pt;height:28pt;background:#16a34a;"><img src="${SAMPLE_JPEG_DATA_URI}" style="display:block;width:52pt;height:28pt;object-fit:cover;"></div>
    <div style="margin-left:100pt;width:54pt;height:22pt;background:#1d4ed8;transform:translateX(-90pt);box-shadow:5pt 5pt 0 0 #16a34a;"></div>
    <div style="width:92pt;height:20pt;overflow:hidden;border:0.75pt solid #cbd5e1;"><div style="margin-top:24pt;font-size:9pt;line-height:11pt;text-shadow:0 -20pt 0 #16a34a;">SHADOW-IN</div></div>
  </div>
  <div class="paint-row">
    <span style="font-size:13pt;line-height:20pt;padding:2pt 4pt;background:#e2e8f0;">Base<sub style="font-size:8.5pt;">Sub</sub><span style="display:inline-block;vertical-align:top;padding-top:10pt;"><span>IB</span></span></span>
    <span style="font-size:14pt;font-weight:700;background:linear-gradient(90deg,rgba(239,68,68,0.55),rgba(37,99,235,1));-webkit-background-clip:text;color:transparent;">CLIPTEXT</span>
    <span style="display:inline-block;margin-left:6.3pt;"><svg width="88" height="32" style="overflow:hidden;filter:drop-shadow(2pt 2pt 0 #2563eb);"><foreignObject x="0" y="0" width="88" height="32"><div xmlns="http://www.w3.org/1999/xhtml" style="width:76pt;height:20pt;background:#22c55e;font-size:8.5pt;padding:2pt;">FO-SUBPX</div></foreignObject></svg></span>
  </div>

  <div class="wide-sec">
    <h2>5. Named Page Width Switch (@page wide -> A4 Landscape)</h2>
    <div style="margin-left:480pt;background:#dbeafe;padding:4pt 8pt;border:0.75pt solid #2563eb;">FARRIGHT-LANDSCAPE-CONTENT</div>
  </div>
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

  // Group 4: 12 targeted CSS & I18n 1:1 parity micro-tests
  for (const m of buildMicroTests()) {
    cases.push({
      ...m,
      pageSize: 'A4',
      landscape: false,
    });
  }

  // Group 5: 13 adversarial Blink Parity v3 audit cases (Modules A-F)
  for (const b of buildBlinkAuditTests()) {
    cases.push({
      ...b,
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
      (c) =>
        c.id !== 'preset-stress50' &&
        c.id !== 'preset-stress100' &&
        c.id !== 'preset-gcpm' &&
        c.group !== 'blink'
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
