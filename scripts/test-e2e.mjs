#!/usr/bin/env node
/**
 * Comprehensive End-to-End Test Suite for bloodpdf v1.0.0.
 *
 * Zero external dependencies — uses only Node.js built-ins and runs cleanly
 * on both macOS and Ubuntu CI.
 *
 * Verifies:
 *  1. Native CLI (`dist/bloodpdf`): flags, stdin/stdout, CSS, fonts, geometry, JSON telemetry, error codes
 *  2. All 6 production presets (`web/presets.js`):
 *       - Rendered via BOTH Native CLI (`dist/bloodpdf`) AND Wasm SDK (`sdk/js/index.mjs`)
 *       - 100% cross-platform byte-for-byte SHA-256 match (Native CLI === Wasm SDK)
 *       - Strict PDF 1.7 structural + exact byte-offset `xref` table validation
 *       - Expected page counts, `/Outlines`, `/Annots`, `/ToUnicode` CMaps
 *       - Clean UTF-8 `pdftotext` extraction (Turkish `ğüşiöçĞÜŞİÖÇ`, `₺`, `€`, 0 `U+FFFD`) when `pdftotext` is on PATH
 *  3. Security & repo hygiene invariants (`caps: []`, 0 `unsafe`/`std.Unsafe`, `toolchain: "0.0.25"`,
 *     0 Wasm host imports, 0 tracked `.wasm`/`.pdf` binaries in git)
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const nativeBin = join(repoRoot, 'dist', 'bloodpdf');
const distWasmPath = join(repoRoot, 'dist', 'bloodpdf.wasm');
const sdkWasmPath = join(repoRoot, 'sdk', 'js', 'bloodpdf.wasm');
const sdkIndexUrl = pathToFileURL(join(repoRoot, 'sdk', 'js', 'index.mjs')).href;
const presetsUrl = pathToFileURL(join(repoRoot, 'web', 'presets.js')).href;
const fontsDir = join(repoRoot, 'web', 'fonts');

const latin1 = new TextDecoder('latin1');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function runCli(args, options = {}) {
  return spawnSync(nativeBin, args, {
    cwd: repoRoot,
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

function hasPdftotext() {
  const r = spawnSync('pdftotext', ['-v'], { encoding: 'utf8', timeout: 5000 });
  return !r.error && (r.status === 0 || (r.stderr && r.stderr.includes('pdftotext')));
}

/**
 * Verify PDF 1.7 header, exact byte-offset xref table (every in-use entry
 * points to exact `N 0 obj`), `/Root /Catalog`, `/Pages /Count`, and `%%EOF`.
 */
function assertValidPdf(pdf, label = 'PDF') {
  assert.ok(pdf instanceof Uint8Array, `${label}: expected Uint8Array`);
  assert.ok(pdf.byteLength > 200, `${label}: PDF too small (${pdf.byteLength} bytes)`);

  const head = latin1.decode(pdf.subarray(0, 8));
  assert.equal(head, '%PDF-1.7', `${label}: expected %PDF-1.7 header, got ${JSON.stringify(head)}`);

  const text = latin1.decode(pdf);
  assert.ok(text.trimEnd().endsWith('%%EOF'), `${label}: missing %%EOF trailer`);

  const startxrefMatch = /startxref\r?\n(\d+)\r?\n%%EOF\s*$/.exec(text);
  assert.ok(startxrefMatch, `${label}: missing startxref before %%EOF`);
  const xrefOffset = Number(startxrefMatch[1]);
  assert.ok(xrefOffset > 0 && xrefOffset < pdf.byteLength, `${label}: startxref offset out of bounds`);

  const xrefSlice = latin1.decode(pdf.subarray(xrefOffset));
  assert.ok(xrefSlice.startsWith('xref\n') || xrefSlice.startsWith('xref\r\n'), `${label}: invalid xref start`);

  const trailerIdx = xrefSlice.indexOf('trailer');
  assert.ok(trailerIdx > 0, `${label}: missing trailer`);

  const lines = xrefSlice.slice(0, trailerIdx).trim().split(/\r?\n/);
  assert.equal(lines[0].trim(), 'xref', `${label}: malformed xref line`);

  let idx = 1;
  let totalEntries = 0;
  const objOffsets = new Map();

  while (idx < lines.length) {
    const hdr = /^(\d+)\s+(\d+)$/.exec(lines[idx].trim());
    assert.ok(hdr, `${label}: invalid xref subsection header: ${JSON.stringify(lines[idx])}`);
    const firstObj = Number(hdr[1]);
    const count = Number(hdr[2]);
    idx++;

    for (let k = 0; k < count; k++) {
      assert.ok(idx < lines.length, `${label}: truncated xref entries`);
      const m = /^(\d{10}) (\d{5}) ([fn])\s*$/.exec(lines[idx]);
      assert.ok(m, `${label}: malformed xref entry: ${JSON.stringify(lines[idx])}`);
      idx++;
      totalEntries++;

      const objNum = firstObj + k;
      const offset = Number(m[1]);
      const gen = Number(m[2]);
      const state = m[3];

      if (objNum === 0) {
        assert.equal(state, 'f', `${label}: object 0 must be free`);
        assert.equal(gen, 65535, `${label}: object 0 gen must be 65535`);
      } else if (state === 'n') {
        assert.ok(offset > 0 && offset < xrefOffset, `${label}: obj ${objNum} offset ${offset} out of bounds`);
        const prefix = latin1.decode(pdf.subarray(offset, Math.min(offset + 32, pdf.byteLength)));
        const expected = `${objNum} 0 obj`;
        assert.ok(
          prefix.startsWith(expected) && /[\r\n\s]/.test(prefix[expected.length] || ''),
          `${label}: obj ${objNum} offset ${offset} points to ${JSON.stringify(prefix.slice(0, 20))}`
        );
        objOffsets.set(objNum, offset);
      }
    }
  }

  const trailer = xrefSlice.slice(trailerIdx);
  const sizeMatch = /\/Size\s+(\d+)/.exec(trailer);
  assert.ok(sizeMatch, `${label}: trailer missing /Size`);
  assert.equal(Number(sizeMatch[1]), totalEntries, `${label}: /Size mismatch`);

  const rootMatch = /\/Root\s+(\d+)\s+0\s+R/.exec(trailer);
  assert.ok(rootMatch, `${label}: trailer missing /Root`);
  const rootOff = objOffsets.get(Number(rootMatch[1]));
  assert.ok(rootOff !== undefined, `${label}: /Root not in xref`);
  const rootSnippet = latin1.decode(pdf.subarray(rootOff, Math.min(rootOff + 256, pdf.byteLength)));
  assert.ok(rootSnippet.includes('/Type /Catalog'), `${label}: /Root missing /Type /Catalog`);

  return { text, objOffsets };
}

function extractMediaBoxes(pdf) {
  const text = latin1.decode(pdf);
  const boxes = [];
  const re = /\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    boxes.push([Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]);
  }
  return boxes;
}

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

function buildPatternPngDataUri(width = 8, height = 8) {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA

  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * stride + 1 + x * 4;
      const checker = ((x >> 1) + (y >> 1)) % 2 === 0;
      raw[o] = checker ? 200 : 15;
      raw[o + 1] = checker ? 16 : 23;
      raw[o + 2] = checker ? 46 : 42;
      raw[o + 3] = checker ? 220 : 180;
    }
  }
  const chunks = [
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const png = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    png.set(c, p);
    p += c.length;
  }
  return `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
}

function buildKitchenSinkHtml() {
  const pngUri = buildPatternPngDataUri(8, 8);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>bloodpdf v1.0.0 — HTML5 + CSS3 Conformance Kitchen Sink</title>
  <meta name="author" content="İlyas Akın" />
  <style>
    :root {
      --crimson: #c8102e;
      --ink: #0f172a;
      --muted: #475569;
      --line: #cbd5e1;
      --surface: #f8fafc;
    }
    @page {
      size: A4 portrait;
      margin: 18mm 14mm 18mm 14mm;
      @top-left {
        content: string(sec-title, first);
        font-family: "IBM Plex Mono", monospace;
        font-size: 7.5pt;
        font-weight: 700;
        color: #c8102e;
      }
      @top-right {
        content: "HTML5 + CSS3 CONFORMANCE";
        font-family: "IBM Plex Mono", monospace;
        font-size: 7pt;
        color: #64748b;
      }
      @bottom-left {
        content: "bloodpdf v1.0.0 · caps: [] · 0 Wasm Imports";
        font-family: "IBM Plex Sans", sans-serif;
        font-size: 7.5pt;
        color: #64748b;
      }
      @bottom-right {
        content: "Page " counter(page) " of " counter(pages);
        font-family: "IBM Plex Mono", monospace;
        font-size: 7.5pt;
        font-weight: 700;
        color: #0f172a;
      }
    }
    @page wide-appendix {
      size: A4 landscape;
      margin: 15mm 14mm 15mm 14mm;
      @top-left {
        content: string(sec-title, first);
        font-family: "IBM Plex Mono", monospace;
        font-size: 7.5pt;
        font-weight: 700;
        color: #047857;
      }
      @bottom-right {
        content: "Landscape Appendix · Page " counter(page) " of " counter(pages);
        font-family: "IBM Plex Mono", monospace;
        font-size: 7.5pt;
        color: #0f172a;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "IBM Plex Sans", sans-serif;
      font-size: 8.8pt;
      line-height: 1.42;
      color: var(--ink);
    }
    .hero {
      background: radial-gradient(circle at 20% 30%, #c8102e 0%, #7f1d1d 48%, #0f172a 100%);
      color: #ffffff;
      padding: 14pt 16pt;
      border-radius: 8pt;
      margin-bottom: 12pt;
    }
    .hero h1 {
      margin: 0 0 3pt 0;
      font-size: 15.5pt;
      color: #ffffff;
      string-set: sec-title content();
    }
    .hero p { margin: 0; font-size: 8.4pt; color: #e2e8f0; }
    h2.sec-head {
      font-size: 11pt;
      margin: 10pt 0 6pt 0;
      padding-bottom: 3pt;
      border-bottom: 1.2pt solid var(--crimson);
      string-set: sec-title content();
    }
    .sem-row { margin-bottom: 7pt; }
    fieldset {
      border: 1pt solid var(--line);
      border-radius: 6pt;
      padding: 8pt 10pt;
      margin: 6pt 0 9pt 0;
      background-color: var(--surface);
    }
    legend {
      font-weight: 700;
      font-size: 8.4pt;
      color: var(--crimson);
      padding: 0 5pt;
    }
    .form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 7pt 12pt;
    }
    .field label {
      display: block;
      font-size: 7.4pt;
      font-weight: 700;
      color: var(--muted);
      margin-bottom: 2pt;
    }
    .inline-controls {
      display: flex;
      align-items: center;
      gap: 8pt;
      flex-wrap: wrap;
      margin-top: 6pt;
    }
    details {
      border: 0.8pt solid var(--line);
      border-radius: 5pt;
      padding: 5pt 8pt;
      margin-bottom: 5pt;
      background-color: #ffffff;
    }
    summary {
      font-weight: 700;
      color: var(--ink);
    }
    .float-zone {
      display: flow-root;
      border: 0.8pt solid var(--line);
      border-radius: 6pt;
      padding: 8pt;
      margin-bottom: 8pt;
      background-color: #ffffff;
    }
    .float-card {
      float: left;
      width: 125pt;
      margin: 0 10pt 4pt 0;
      padding: 7pt 8pt;
      background: repeating-linear-gradient(45deg, #fef2f2 0pt, #fef2f2 6pt, #fee2e2 6pt, #fee2e2 12pt);
      border: 1pt solid #fca5a5;
      border-radius: 5pt;
      font-size: 7.8pt;
    }
    .clear-bar {
      clear: both;
      padding-top: 4pt;
      border-top: 0.75pt dashed var(--line);
      font-size: 7.8pt;
      color: var(--muted);
    }
    .multicol {
      column-count: 2;
      column-gap: 14pt;
      column-rule: 1pt solid var(--line);
      margin-bottom: 9pt;
      font-size: 8.2pt;
    }
    .typo-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8pt;
      margin-bottom: 8pt;
    }
    .typo-card {
      border: 0.8pt solid var(--line);
      border-radius: 5pt;
      padding: 6pt 8pt;
      background-color: var(--surface);
      font-size: 8pt;
    }
    .tr-upper { text-transform: uppercase; font-weight: 700; color: var(--crimson); }
    .tr-lower { text-transform: lowercase; font-weight: 700; color: #047857; }
    .smallcaps { font-variant: small-caps; font-size: 9pt; }
    .ellipsis-box {
      width: 140pt;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      border: 0.75pt solid #94a3b8;
      padding: 2pt 5pt;
      background-color: #ffffff;
      font-family: "IBM Plex Mono", monospace;
      font-size: 7.5pt;
    }
    .rtl-box {
      direction: rtl;
      text-align: right;
      border: 0.75pt solid #94a3b8;
      padding: 3pt 6pt;
      background-color: #ffffff;
    }
    .counter-list {
      counter-reset: item;
      margin: 4pt 0 0 0;
      padding-left: 0;
      list-style: none;
    }
    .counter-list li {
      counter-increment: item;
      margin-bottom: 2pt;
    }
    .counter-list li::before {
      content: "Step " counter(item) ": ";
      font-weight: 700;
      color: var(--crimson);
    }
    .page-break { break-before: page; }
    .area-grid {
      display: grid;
      grid-template-areas:
        "hdr hdr"
        "nav main"
        "ftr ftr";
      grid-template-columns: 120pt 1fr;
      gap: 6pt;
      margin-bottom: 10pt;
    }
    .ga-hdr { grid-area: hdr; background-color: #0f172a; color: #ffffff; padding: 6pt 9pt; border-radius: 4pt; font-weight: 700; }
    .ga-nav { grid-area: nav; background-color: #f1f5f9; padding: 6pt 8pt; border-radius: 4pt; border: 0.75pt solid var(--line); }
    .ga-main { grid-area: main; background-color: #ffffff; padding: 6pt 9pt; border-radius: 4pt; border: 0.75pt solid var(--line); }
    .ga-ftr { grid-area: ftr; background-color: #fef2f2; color: #991b1b; padding: 5pt 9pt; border-radius: 4pt; font-size: 7.8pt; }
    .autofit-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(115pt, 1fr));
      gap: 8pt;
      margin-bottom: 10pt;
    }
    .af-card {
      padding: 8pt;
      border-radius: 6pt;
      background-color: #ffffff;
      border: 1pt solid var(--line);
      box-shadow: inset 0 2pt 6pt rgba(15, 23, 42, 0.22);
    }
    .outlined-box {
      outline: 2pt dashed var(--crimson);
      outline-offset: 3pt;
    }
    .visuals-row {
      display: flex;
      gap: 10pt;
      align-items: center;
      margin-bottom: 10pt;
    }
    .clip-ribbon {
      background-color: var(--crimson);
      color: #ffffff;
      font-weight: 700;
      font-size: 8pt;
      padding: 7pt 16pt 7pt 10pt;
      clip-path: polygon(0% 0%, 88% 0%, 100% 50%, 88% 100%, 0% 100%);
    }
    .bg-swatch {
      width: 64pt;
      height: 36pt;
      border: 1pt solid var(--ink);
      border-radius: 4pt;
      background-image: url("${pngUri}");
      background-size: 16pt 16pt;
      background-repeat: repeat;
    }
    .fit-img {
      width: 64pt;
      aspect-ratio: 16 / 9;
      object-fit: cover;
      border: 1pt solid var(--ink);
      border-radius: 4pt;
    }
    .tables-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10pt;
      margin-bottom: 10pt;
    }
    table.cap-tbl {
      width: 100%;
      border-collapse: collapse;
      font-size: 7.8pt;
    }
    table.cap-tbl caption {
      font-weight: 700;
      font-size: 8pt;
      color: var(--ink);
      padding: 3pt 0;
    }
    table.cap-top caption { caption-side: top; }
    table.cap-bottom caption { caption-side: bottom; color: var(--crimson); }
    table.cap-tbl th, table.cap-tbl td {
      border: 0.75pt solid var(--line);
      padding: 4pt 6pt;
      text-align: left;
    }
    table.cap-tbl th { background-color: #0f172a; color: #ffffff; }
    .svg-panel {
      border: 1pt solid var(--line);
      border-radius: 6pt;
      padding: 8pt;
      background-color: #ffffff;
      text-align: center;
    }
    .appendix-sheet {
      page: wide-appendix;
    }
  </style>
</head>
<body>
  <div class="hero">
    <h1>1. HTML5 Semantics &amp; Form Controls</h1>
    <p>Wave 2 Full Spec Conformance Kitchen Sink — Pure Blood (<code>caps: []</code>, 0 Wasm imports, deterministic PDF 1.7)</p>
  </div>

  <div class="sem-row">
    Inline HTML5 elements: <mark>highlighted mark</mark>, <q>quoted phrase</q>,
    <abbr title="WebAssembly">Wasm</abbr>, <kbd>Ctrl+P</kbd>, <del>legacy</del> <ins>pure-Blood</ins>,
    H<sub>2</sub>O and 2<sup>10</sup>.
  </div>

  <details open>
    <summary>Open Disclosure Panel (&lt;details open&gt;)</summary>
    <p style="margin: 3pt 0 0 0;">This expanded summary body renders cleanly inside print PDFs.</p>
  </details>
  <details>
    <summary>Collapsed Disclosure Panel (&lt;details&gt;)</summary>
    <p style="margin: 3pt 0 0 0;">COLLAPSED_SECRET_BODY_MUST_STAY_HIDDEN</p>
  </details>

  <fieldset>
    <legend>HTML5 Print Form Controls</legend>
    <div class="form-grid">
      <div class="field">
        <label>Full Name (&lt;input type="text"&gt;)</label>
        <input type="text" value="İlyas Akın" />
      </div>
      <div class="field">
        <label>Password (&lt;input type="password"&gt;)</label>
        <input type="password" value="secret123" />
      </div>
      <div class="field">
        <label>Engine Tier (&lt;select&gt;)</label>
        <select>
          <option>Community</option>
          <option selected>Enterprise Zero-Import Wasm</option>
        </select>
      </div>
      <div class="field">
        <label>Notes (&lt;textarea&gt;)</label>
        <textarea rows="2">Deterministic PDF/1.7 form output.</textarea>
      </div>
    </div>
    <input type="hidden" value="HIDDEN_INPUT_VALUE_MUST_NOT_APPEAR" />
    <div class="inline-controls">
      <label><input type="checkbox" checked /> Deterministic</label>
      <label><input type="checkbox" /> Network I/O</label>
      <label><input type="radio" name="mode" checked /> Wasm</label>
      <label><input type="radio" name="mode" /> Native</label>
      <button type="button">Render</button>
      <input type="submit" value="Export PDF" />
      <progress value="78" max="100"></progress>
      <meter value="0.85" min="0" max="1" low="0.3" high="0.7" optimum="0.9"></meter>
    </div>
  </fieldset>

  <h2 class="sec-head">2. Floats, Multi-Column, Counters &amp; Typography</h2>

  <div class="float-zone">
    <div class="float-card">
      <strong>Floated Callout</strong><br />
      <code>float: left</code> with <code>repeating-linear-gradient</code> stripe background.
    </div>
    <p style="margin: 0 0 5pt 0;">
      Text wraps naturally alongside the left-floated callout box inside a <code>display: flow-root</code> block formatting context, ensuring the container expands cleanly to contain the float without overflowing into following sections.
    </p>
    <div class="clear-bar">Cleared footer bar (<code>clear: both</code>) sits strictly beneath the floated callout.</div>
  </div>

  <div class="multicol">
    Balanced multi-column flow divides prose evenly across two columns separated by a crisp vertical <code>column-rule</code>. Pure-Blood layout computes track widths and vertical split height deterministically without invoking any browser engine or host system call. Every column keeps clean typography and exact PDF coordinates across both native CLI and WebAssembly builds.
  </div>

  <div class="typo-grid">
    <div class="typo-card">
      <div>Turkish <code>lang="tr"</code> uppercase: <span lang="tr" class="tr-upper">istanbul şile</span></div>
      <div>Turkish <code>lang="tr"</code> lowercase: <span lang="tr" class="tr-lower">IĞDIR İZMİR</span></div>
      <div class="smallcaps">Small-Caps Typography Sample</div>
      <div style="margin-top: 3pt;">Ellipsis clip: <div class="ellipsis-box">VeryLongUnbreakableIdentifierThatMustTruncateWithEllipsis</div></div>
    </div>
    <div class="typo-card">
      <div class="rtl-box">RTL layout check: (123) bloodpdf — right-to-left</div>
      <ol class="counter-list">
        <li>CSS Counter First Item</li>
        <li>CSS Counter Second Item</li>
        <li>CSS Counter Third Item</li>
      </ol>
    </div>
  </div>

  <div class="page-break"></div>
  <h2 class="sec-head">3. CSS Grid Areas, Auto-Fit, Visuals &amp; Advanced SVG</h2>

  <div class="area-grid">
    <div class="ga-hdr">grid-template-areas: "hdr hdr"</div>
    <div class="ga-nav"><strong>Sidebar (nav)</strong><br />Named track placement.</div>
    <div class="ga-main"><strong>Main Area (main)</strong><br />Spans remaining <code>1fr</code> column cleanly alongside navigation.</div>
    <div class="ga-ftr">Footer Area (ftr) — spans both columns</div>
  </div>

  <div class="autofit-grid">
    <div class="af-card outlined-box"><strong>Auto-Fit Card 1</strong><br />Inset shadow + dashed <code>outline-offset</code>.</div>
    <div class="af-card"><strong>Auto-Fit Card 2</strong><br /><code>repeat(auto-fit, minmax(115pt, 1fr))</code></div>
    <div class="af-card"><strong>Auto-Fit Card 3</strong><br />Inset <code>box-shadow</code> depth cue.</div>
  </div>

  <div class="visuals-row">
    <div class="clip-ribbon">clip-path polygon</div>
    <div class="bg-swatch"></div>
    <img class="fit-img" src="${pngUri}" alt="aspect-ratio object-fit cover" />
    <div style="font-size: 7.8pt; color: var(--muted);">
      Tiled <code>background-image: url(data:...)</code> + <code>aspect-ratio: 16/9</code> &amp; <code>object-fit: cover</code>.
    </div>
  </div>

  <div class="tables-row">
    <table class="cap-tbl cap-top">
      <caption>Top Caption Table (caption-side: top)</caption>
      <thead><tr><th>Feature</th><th>Status</th></tr></thead>
      <tbody>
        <tr><td>grid-template-areas</td><td>Pass</td></tr>
        <tr><td>radial-gradient</td><td>Pass</td></tr>
      </tbody>
    </table>
    <table class="cap-tbl cap-bottom">
      <caption>Bottom Caption Table (caption-side: bottom)</caption>
      <thead><tr><th>Security Gate</th><th>Value</th></tr></thead>
      <tbody>
        <tr><td>Capabilities</td><td>caps: []</td></tr>
        <tr><td>Wasm Imports</td><td>0</td></tr>
      </tbody>
    </table>
  </div>

  <div class="svg-panel">
    <svg xmlns="http://www.w3.org/2000/svg" width="440" height="82" viewBox="0 0 440 82">
      <defs>
        <radialGradient id="orbGrad" cx="40%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#fda4af" />
          <stop offset="55%" stop-color="#c8102e" />
          <stop offset="100%" stop-color="#4c0519" />
        </radialGradient>
        <clipPath id="pillClip">
          <rect x="96" y="14" width="110" height="54" rx="12" />
        </clipPath>
        <symbol id="starBadge" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10" fill="#0f172a" />
          <polygon points="12,4 14.5,9.2 20,10 16,13.8 17,19.2 12,16.5 7,19.2 8,13.8 4,10 9.5,9.2" fill="#f59e0b" />
        </symbol>
      </defs>
      <circle cx="44" cy="41" r="30" fill="url(#orbGrad)" />
      <g clip-path="url(#pillClip)">
        <rect x="96" y="14" width="110" height="54" fill="#1e293b" />
        <circle cx="108" cy="24" r="24" fill="#c8102e" />
        <circle cx="194" cy="60" r="22" fill="#059669" />
      </g>
      <use href="#starBadge" x="224" y="23" width="36" height="36" />
      <text x="278" y="36" font-size="11" font-weight="bold" fill="#0f172a">SVG <tspan fill="#c8102e">radialGradient</tspan></text>
      <text x="278" y="53" font-size="9" fill="#475569"><tspan font-weight="bold">clipPath</tspan> · <tspan fill="#047857">&lt;use&gt;</tspan> · &lt;tspan&gt;</text>
    </svg>
  </div>

  <div class="appendix-sheet">
    <h2 class="sec-head">4. Named Landscape @page Appendix</h2>
    <p>This page switches dynamically to <code>@page wide-appendix { size: A4 landscape; }</code> via CSS <code>page: wide-appendix;</code> while updating the running margin box header with <code>string-set</code>.</p>
    <table class="cap-tbl cap-top">
      <caption>Wide Landscape Conformance Matrix</caption>
      <thead>
        <tr>
          <th>Subsystem</th>
          <th>Wave 2 Additions</th>
          <th>PDF 1.7 Output</th>
          <th>Determinism</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>HTML5 + CSS3</td>
          <td>Forms, details/summary, fieldset/legend, counters, @layer, @supports, nesting</td>
          <td>Vector widgets + Type0 UTF-8</td>
          <td>CLI === Wasm SHA-256</td>
        </tr>
        <tr>
          <td>Layout + Paged Media</td>
          <td>Floats/clear, multi-column, grid-template-areas, named @page, string-set</td>
          <td>Mixed Portrait + Landscape MediaBox</td>
          <td>CLI === Wasm SHA-256</td>
        </tr>
      </tbody>
    </table>
  </div>
</body>
</html>`;
}

function getBundledFonts() {
  const specs = [
    { family: 'IBM Plex Sans', weight: 400, style: 'normal', file: 'IBMPlexSans-Regular.ttf' },
    { family: 'IBM Plex Sans', weight: 700, style: 'normal', file: 'IBMPlexSans-Bold.ttf' },
    { family: 'IBM Plex Sans', weight: 400, style: 'italic', file: 'IBMPlexSans-Italic.ttf' },
    { family: 'IBM Plex Mono', weight: 400, style: 'normal', file: 'IBMPlexMono-Regular.ttf' },
    { family: 'IBM Plex Mono', weight: 700, style: 'normal', file: 'IBMPlexMono-Bold.ttf' },
  ];
  return specs.map((s) => {
    const fullPath = join(fontsDir, s.file);
    assert.ok(existsSync(fullPath), `Missing bundled font: ${fullPath}`);
    return { ...s, path: fullPath, data: new Uint8Array(readFileSync(fullPath)) };
  });
}

function getScriptFonts() {
  const specs = [
    { family: 'Noto Sans Arabic', weight: 400, style: 'normal', file: 'NotoSansArabic-Regular.ttf' },
    { family: 'Noto Sans Arabic', weight: 700, style: 'normal', file: 'NotoSansArabic-Bold.ttf' },
    { family: 'Noto Sans Hebrew', weight: 400, style: 'normal', file: 'NotoSansHebrew-Regular.ttf' },
    { family: 'Noto Sans Hebrew', weight: 700, style: 'normal', file: 'NotoSansHebrew-Bold.ttf' },
    { family: 'Noto Sans Devanagari', weight: 400, style: 'normal', file: 'NotoSansDevanagari-Regular.ttf' },
    { family: 'Noto Sans Thai', weight: 400, style: 'normal', file: 'NotoSansThai-Regular.ttf' },
    { family: 'Noto Sans Georgian', weight: 400, style: 'normal', file: 'NotoSansGeorgian-Regular.ttf' },
    { family: 'Noto Sans Armenian', weight: 400, style: 'normal', file: 'NotoSansArmenian-Regular.ttf' },
    { family: 'Noto Sans CJK Subset', weight: 400, style: 'normal', file: 'NotoSansCJK-Subset.ttf' },
  ];
  return specs.map((s) => {
    const fullPath = join(fontsDir, s.file);
    assert.ok(existsSync(fullPath), `Missing script font: ${fullPath}`);
    return { ...s, path: fullPath, data: new Uint8Array(readFileSync(fullPath)) };
  });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  [${String(passed).padStart(2, '0')}] ${name}`);
}

async function main() {
  console.log('Running bloodpdf End-to-End CLI, Wasm, Preset & Security test suite ...\n');

  assert.ok(existsSync(nativeBin), `Missing native CLI binary: ${nativeBin} (run ./scripts/build.sh --release)`);
  assert.ok(existsSync(distWasmPath), `Missing Wasm module: ${distWasmPath} (run ./scripts/build.sh --release)`);

  const { createEngine } = await import(sdkIndexUrl);
  const { PRESETS } = await import(presetsUrl);
  const bundledFonts = getBundledFonts();
  const scriptFonts = getScriptFonts();
  const pdftotextAvailable = hasPdftotext();
  console.log(`  INFO  pdftotext on PATH: ${pdftotextAvailable ? 'yes (full UTF-8 extraction enabled)' : 'no (skipping pdftotext checks)'}\n`);

  const workDir = mkdtempSync(join(tmpdir(), 'bloodpdf-e2e-'));

  try {
    // ========================================================================
    // PART 1: Native CLI (`dist/bloodpdf`) tests
    // ========================================================================
    await test('CLI: --version & -V print exact version matching package.json', async () => {
      const expectedVersion = JSON.parse(readFileSync(join(repoRoot, 'sdk/js/package.json'), 'utf8')).version;
      for (const flag of ['--version', '-V']) {
        const res = runCli([flag], { encoding: 'utf8' });
        assert.equal(res.status, 0, `${flag} exited with ${res.status}: ${res.stderr}`);
        assert.equal(res.stdout.trim(), `bloodpdf ${expectedVersion}`);
      }
    });

    await test('CLI: --help & -h print usage & documented flags', async () => {
      for (const flag of ['--help', '-h']) {
        const res = runCli([flag], { encoding: 'utf8' });
        assert.equal(res.status, 0, `${flag} exited with ${res.status}`);
        assert.ok(res.stdout.includes('USAGE:'), `${flag}: missing USAGE:`);
        for (const opt of ['--stdin', '--css', '--font', '--page-size', '--landscape', '--no-compress', '--margin', '--json']) {
          assert.ok(res.stdout.includes(opt), `${flag}: missing ${opt} in help text`);
        }
      }
    });

    const sampleHtmlPath = join(workDir, 'sample.html');
    const sampleHtml = `<!doctype html><html><head><title>CLI Test</title></head><body>
      <h1>bloodpdf CLI Integration</h1>
      <p class="lead">Hello from native CLI.</p>
      <p class="second">Second paragraph for CSS override checks.</p>
    </body></html>`;
    writeFileSync(sampleHtmlPath, sampleHtml, 'utf8');

    await test('CLI: <in.html> -o <out.pdf>, -o - stdout, and --stdin match byte-for-byte', async () => {
      const fileOutPath = join(workDir, 'file-out.pdf');
      const rFile = runCli([sampleHtmlPath, '-o', fileOutPath]);
      assert.equal(rFile.status, 0, `file output failed: ${rFile.stderr}`);
      const fileBytes = new Uint8Array(readFileSync(fileOutPath));
      assertValidPdf(fileBytes, 'CLI file output');

      // -o - stdout
      const rStdout = runCli([sampleHtmlPath, '-o', '-']);
      assert.equal(rStdout.status, 0, `-o - failed: ${rStdout.stderr}`);
      const stdoutBytes = new Uint8Array(rStdout.stdout);
      assertValidPdf(stdoutBytes, 'CLI stdout output');
      assert.equal(sha256(stdoutBytes), sha256(fileBytes), '-o - must match -o <file> byte-for-byte');

      // --stdin -> file
      const stdinOutPath = join(workDir, 'stdin-out.pdf');
      const rStdinFile = runCli(['--stdin', '-o', stdinOutPath], { input: sampleHtml });
      assert.equal(rStdinFile.status, 0, `--stdin failed: ${rStdinFile.stderr}`);
      const stdinFileBytes = new Uint8Array(readFileSync(stdinOutPath));
      assert.equal(sha256(stdinFileBytes), sha256(fileBytes), '--stdin must match file input byte-for-byte');

      // --stdin -> stdout (`-o -`)
      const rStdinStdout = runCli(['--stdin', '-o', '-'], { input: sampleHtml });
      assert.equal(rStdinStdout.status, 0, `--stdin -o - failed: ${rStdinStdout.stderr}`);
      const stdinStdoutBytes = new Uint8Array(rStdinStdout.stdout);
      assert.equal(sha256(stdinStdoutBytes), sha256(fileBytes), '--stdin -o - must match byte-for-byte');
    });

    await test('CLI: --css single & multiple stylesheets apply in cascade order', async () => {
      const css1 = join(workDir, 'one.css');
      const css2 = join(workDir, 'two.css');
      writeFileSync(css1, 'body { color: #1e293b; } .second { break-before: auto; }', 'utf8');
      writeFileSync(css2, '.second { break-before: page; color: #c8102e; }', 'utf8');

      const out1 = join(workDir, 'css-single.pdf');
      const r1 = runCli([sampleHtmlPath, '--css', css1, '-o', out1, '--json'], { encoding: 'utf8' });
      assert.equal(r1.status, 0, `single --css failed: ${r1.stderr}`);
      const j1 = JSON.parse(r1.stdout.trim());
      assert.equal(j1.pages, 1);

      const out2 = join(workDir, 'css-multi.pdf');
      const r2 = runCli([sampleHtmlPath, '--css', css1, '--css', css2, '-o', out2, '--json'], { encoding: 'utf8' });
      assert.equal(r2.status, 0, `multi --css failed: ${r2.stderr}`);
      const j2 = JSON.parse(r2.stdout.trim());
      assert.equal(j2.pages, 2, 'second --css file must override first and force page break');
      assertValidPdf(new Uint8Array(readFileSync(out2)), 'CLI multi --css');
    });

    await test('CLI: --font embeds multiple IBM Plex TrueType fonts for Turkish UTF-8', async () => {
      const trHtml = join(workDir, 'turkish.html');
      writeFileSync(
        trHtml,
        `<!doctype html><html><head><style>
          body { font-family: "IBM Plex Sans", sans-serif; }
          code { font-family: "IBM Plex Mono", monospace; }
        </style></head><body>
          <h1>İstanbul — Şirket Raporu</h1>
          <p><strong>ğüşiöçĞÜŞİÖÇ</strong> · <em>₺114.600,00</em> · <code>€3.180,00</code></p>
        </body></html>`,
        'utf8'
      );
      const outPath = join(workDir, 'turkish.pdf');
      const fontArgs = bundledFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const r = runCli([trHtml, ...fontArgs, '-o', outPath]);
      assert.equal(r.status, 0, `--font failed: ${r.stderr}`);
      const bytes = new Uint8Array(readFileSync(outPath));
      const { text } = assertValidPdf(bytes, 'CLI Turkish --font');
      assert.ok(text.includes('/Subtype /Type0') && text.includes('/ToUnicode '), 'Expected Type0 + /ToUnicode');
    });

    await test('CLI: --page-size A0..A6|Letter|Legal|Tabloid|Ledger|W,H & --landscape emit Chrome 300-DPI /MediaBox dimensions', async () => {
      const cases = [
        { args: ['--page-size', 'A4'], w: 595.92, h: 841.92 },
        { args: ['--page-size', 'Letter'], w: 612.0, h: 792.0 },
        { args: ['--page-size', 'Legal'], w: 612.0, h: 1008.0 },
        { args: ['--page-size', 'Tabloid'], w: 792.0, h: 1224.0 },
        { args: ['--page-size', 'Ledger'], w: 1224.0, h: 792.0 },
        { args: ['--page-size', 'A0'], w: 2383.92, h: 3371.04 },
        { args: ['--page-size', 'A6'], w: 298.08, h: 420.0 },
        { args: ['--page-size', '100mm,50mm', '--margin', '5mm'], w: 283.92, h: 142.08 },
        { args: ['--page-size', 'A4', '--landscape'], w: 841.92, h: 595.92 },
        { args: ['--page-size', 'Letter', '--landscape'], w: 792.0, h: 612.0 },
        { args: ['--page-size', 'Legal', '--landscape'], w: 1008.0, h: 612.0 },
      ];
      for (const c of cases) {
        const r = runCli([sampleHtmlPath, ...c.args, '-o', '-']);
        assert.equal(r.status, 0, `${c.args.join(' ')} failed: ${r.stderr}`);
        const pdf = new Uint8Array(r.stdout);
        assertValidPdf(pdf, `CLI ${c.args.join(' ')}`);
        const boxes = extractMediaBoxes(pdf);
        assert.ok(boxes.length >= 1);
        for (const box of boxes) {
          assert.ok(Math.abs(box[2] - c.w) < 0.05, `${c.args.join(' ')} width=${box[2]} expected ${c.w}`);
          assert.ok(Math.abs(box[3] - c.h) < 0.05, `${c.args.join(' ')} height=${box[3]} expected ${c.h}`);
        }
      }
    });

    await test('CLI: --margin 15mm & 20mm,15mm match Wasm SDK output byte-for-byte', async () => {
      const engine = await createEngine(distWasmPath);
      try {
        for (const margin of ['15mm', '20mm,15mm', '10mm,15mm,20mm,25mm']) {
          const r = runCli([sampleHtmlPath, '--page-size', 'A4', '--margin', margin, '-o', '-']);
          assert.equal(r.status, 0, `--margin ${margin} failed: ${r.stderr}`);
          const cliBytes = new Uint8Array(r.stdout);
          assertValidPdf(cliBytes, `CLI --margin ${margin}`);

          const wasmBytes = engine.render(sampleHtml, { pageSize: 'A4', margin });
          assert.equal(
            sha256(cliBytes),
            sha256(wasmBytes),
            `CLI --margin ${margin} must match Wasm SDK byte-for-byte`
          );
        }
      } finally {
        engine.dispose();
      }
    });

    await test('CLI: --json emits valid JSON {bytes, pages, render_ms} (stdout for file, stderr for -o -)', async () => {
      const outPath = join(workDir, 'json-out.pdf');
      const r1 = runCli([sampleHtmlPath, '-o', outPath, '--json'], { encoding: 'utf8' });
      assert.equal(r1.status, 0, `--json failed: ${r1.stderr}`);
      const m1 = JSON.parse(r1.stdout.trim());
      const fileBytes = readFileSync(outPath);
      assert.equal(m1.bytes, fileBytes.byteLength);
      assert.equal(m1.pages, 1);
      assert.equal(typeof m1.render_ms, 'number');
      assert.ok(m1.render_ms >= 0);

      // When writing PDF to stdout (`-o -`), JSON telemetry goes cleanly to stderr
      const r2 = runCli([sampleHtmlPath, '-o', '-', '--json']);
      assert.equal(r2.status, 0);
      const m2 = JSON.parse(r2.stderr.toString('utf8').trim());
      assert.equal(m2.bytes, r2.stdout.byteLength);
      assert.equal(m2.pages, 1);
      assert.ok(m2.render_ms >= 0);
    });

    await test('CLI & Wasm: --no-compress / compress: false omits /FlateDecode, matches SHA-256 & preserves pdftotext', async () => {
      const compPath = join(workDir, 'no-compress-default.pdf');
      const rawCliPath = join(workDir, 'no-compress-cli.pdf');
      const rawLandPath = join(workDir, 'no-compress-land.pdf');
      const rows = Array.from(
        { length: 35 },
        (_, i) => `<tr><td>Item ${i + 1}</td><td>İstanbul ğüşiöç — ₺${(i + 1) * 100}</td></tr>`
      ).join('');
      const ncHtml = `<!doctype html><html><head><style>body{font-family:"IBM Plex Sans",sans-serif;}</style></head><body><h1>Uncompressed Stream Check</h1><table>${rows}</table></body></html>`;
      const ncInPath = join(workDir, 'no-compress.html');
      writeFileSync(ncInPath, ncHtml, 'utf8');

      const fontArgs = bundledFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const rComp = runCli([ncInPath, ...fontArgs, '-o', compPath], { encoding: 'utf8' });
      assert.equal(rComp.status, 0, `compressed CLI failed: ${rComp.stderr}`);
      const rRaw = runCli([ncInPath, ...fontArgs, '--no-compress', '-o', rawCliPath], { encoding: 'utf8' });
      assert.equal(rRaw.status, 0, `--no-compress CLI failed: ${rRaw.stderr}`);
      const rLand = runCli([ncInPath, ...fontArgs, '--landscape', '--no-compress', '-o', rawLandPath], { encoding: 'utf8' });
      assert.equal(rLand.status, 0, `--landscape --no-compress CLI failed: ${rLand.stderr}`);

      const compBytes = new Uint8Array(readFileSync(compPath));
      const rawCliBytes = new Uint8Array(readFileSync(rawCliPath));
      const rawLandBytes = new Uint8Array(readFileSync(rawLandPath));
      assertValidPdf(compBytes, 'CLI compressed');
      assertValidPdf(rawCliBytes, 'CLI --no-compress');
      assertValidPdf(rawLandBytes, 'CLI --landscape --no-compress');
      assert.ok(rawCliBytes.byteLength > compBytes.byteLength, 'uncompressed PDF should be larger than Flate-compressed PDF');

      // Check page content stream object has no /FlateDecode
      const checkPageStreamsUncompressed = (pdf, label) => {
        const txt = latin1.decode(pdf);
        const contentsRefs = [...txt.matchAll(/\/Type\s+\/Page\b[\s\S]*?\/Contents\s+(\d+)\s+0\s+R/g)].map((m) => Number(m[1]));
        assert.ok(contentsRefs.length >= 1, `${label}: no page /Contents found`);
        for (const id of contentsRefs) {
          const objRe = new RegExp(`\\b${id} 0 obj\\s*<<([\\s\\S]*?)>>\\s*stream`);
          const m = objRe.exec(txt);
          assert.ok(m, `${label}: missing stream dict for content obj ${id}`);
          assert.ok(!m[1].includes('/FlateDecode'), `${label}: content obj ${id} must not use /FlateDecode`);
        }
      };
      checkPageStreamsUncompressed(rawCliBytes, 'CLI --no-compress');
      checkPageStreamsUncompressed(rawLandBytes, 'CLI --landscape --no-compress');

      // Verify CLI === Wasm byte-for-byte SHA-256 for both portrait and landscape compress: false
      const eng = await createEngine(distWasmPath);
      try {
        for (const f of bundledFonts) {
          eng.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
        }
        const wasmRaw = eng.render(ncHtml, { compress: false });
        const wasmLand = eng.render(ncHtml, { landscape: true, compress: false });
        assert.equal(sha256(rawCliBytes), sha256(wasmRaw), 'CLI --no-compress must match Wasm compress: false byte-for-byte');
        assert.equal(sha256(rawLandBytes), sha256(wasmLand), 'CLI --landscape --no-compress must match Wasm byte-for-byte');
      } finally {
        eng.dispose();
      }

      if (pdftotextAvailable) {
        const pComp = spawnSync('pdftotext', [compPath, '-'], { encoding: 'utf8', timeout: 10_000 });
        const pRaw = spawnSync('pdftotext', [rawCliPath, '-'], { encoding: 'utf8', timeout: 10_000 });
        assert.equal(pComp.status, 0);
        assert.equal(pRaw.status, 0);
        assert.equal(pRaw.stdout, pComp.stdout, '--no-compress pdftotext output must match compressed PDF identically');
        assert.ok(pRaw.stdout.includes('Uncompressed Stream Check') && pRaw.stdout.includes('İstanbul ğüşiöç'));
      }
    });

    await test('CLI: invalid invocations return non-zero exit codes with error diagnostics', async () => {
      const errCases = [
        { label: 'missing input file', args: [join(workDir, 'does-not-exist.html'), '-o', join(workDir, 'x.pdf')], expectCode: 1 },
        { label: 'unknown flag', args: ['--no-such-flag'], expectCode: 2 },
        { label: 'bad page size', args: [sampleHtmlPath, '--page-size', 'GalaxySize', '-o', '-'], expectCode: 2 },
        { label: 'missing -o', args: [sampleHtmlPath], expectCode: 2 },
        { label: 'both file and --stdin', args: [sampleHtmlPath, '--stdin', '-o', '-'], expectCode: 2 },
        { label: 'negative margin', args: [sampleHtmlPath, '--margin', '-5mm', '-o', '-'], expectCode: 2 },
        { label: 'invalid margin', args: [sampleHtmlPath, '--margin', 'bogus', '-o', '-'], expectCode: 2 },
      ];
      for (const c of errCases) {
        const r = runCli(c.args, { encoding: 'utf8' });
        assert.equal(
          r.status,
          c.expectCode,
          `${c.label}: expected exit ${c.expectCode}, got ${r.status} (stderr: ${r.stderr})`
        );
        assert.ok(r.stderr.trim().length > 0, `${c.label}: expected non-empty stderr message`);
      }
    });

    // ========================================================================
    // PART 2: All 13 Presets — Native CLI === Wasm SDK Byte-for-Byte Match
    // ========================================================================
    const expectedPresetRules = {
      invoice: { minPages: 1, maxPages: 1, outlines: false, annots: false },
      report: { minPages: 3, maxPages: 10, outlines: true, annots: false },
      showcase: { minPages: 2, maxPages: 4, outlines: false, annots: false },
      catalog: { minPages: 1, maxPages: 1, outlines: false, annots: false },
      telemetry: { minPages: 1, maxPages: 1, outlines: false, annots: false },
      resume: { minPages: 1, maxPages: 1, outlines: false, annots: false },
      spec: { minPages: 3, maxPages: 10, outlines: true, annots: true },
      ticket: { minPages: 1, maxPages: 1, outlines: false, annots: false },
      multilingual: { minPages: 1, maxPages: 1, outlines: false, annots: false },
      stress50: { minPages: 50, maxPages: 120, outlines: false, annots: false },
      stress100: { minPages: 100, maxPages: 160, outlines: false, annots: false },
      'rtl-arabic': { minPages: 1, maxPages: 2, outlines: false, annots: false, extraFonts: true },
      'world-scripts': { minPages: 1, maxPages: 2, outlines: false, annots: false, extraFonts: true },
      gcpm: { minPages: 4, maxPages: 4, outlines: true, annots: true },
    };

    assert.equal(PRESETS.length, 14, `Expected 14 presets in web/presets.js, found ${PRESETS.length}`);

    const wasmEngine = await createEngine(distWasmPath);
    try {
      for (const f of bundledFonts) {
        wasmEngine.registerFont({
          family: f.family,
          weight: f.weight,
          style: f.style,
          data: f.data,
        });
      }

      const cliFontArgs = bundledFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const allScriptFonts = [...bundledFonts, ...scriptFonts];
      const allScriptCliFontArgs = allScriptFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);

      await test('measureAttr: every preset prints the same bytes with all, some or one of its elements measured', () => {
        for (const p of PRESETS) {
          for (const step of [1, 3, Infinity]) {
            let i = 0;
            const html = p.html.replace(/<([a-z][a-z0-9]*)(?=[\s>/])/gi, (tag) => (i++ % step === 0 ? `${tag} data-m=""` : tag));
            const { pdf, measurements } = wasmEngine.renderDetailed(html, { measureAttr: 'data-m' });
            assert.ok(measurements.length > 0 && Buffer.compare(pdf, wasmEngine.renderDetailed(html).pdf) === 0, `${p.id}, 1 in ${step}`);
          }
        }
      });

      await test('Studio: PDF settings match the SDK and stay scoped to one render', async () => {
        const { BrowserBloodPdfEngine } = await import('../web/wasm-client.js');
        const bytes = readFileSync(distWasmPath);
        const { instance, module } = await WebAssembly.instantiate(bytes, {});
        instance.exports.__wasm_call_ctors?.();
        const studio = new BrowserBloodPdfEngine(instance, module, bytes.length);
        for (const font of bundledFonts) studio.registerFont(font);
        const html = '<title>Report</title><h1 style="font-family:IBM Plex Sans">Summary</h1>';
        const baseline = studio.renderDetailed(html).pdf;
        for (const pdfStandard of ['none', 'pdfa-2b', 'pdfa-2u', 'pdfa-2a', 'pdfa-3b', 'pdfa-3u', 'pdfa-3a', 'pdfua-1']) {
          const options = {
            pdfStandard, scale: 0.85, compress: false, tagged: pdfStandard === 'none',
            lang: 'tr-TR', creationDate: '2026-12-30T09:00:00+03:00',
            headerTemplate: '<span style="font-size:9pt" class="title"></span>',
            footerTemplate: '<span style="font-size:9pt" class="pageNumber"></span>',
            attachments: pdfStandard.startsWith('pdfa-3') ? [{
              name: 'invoice.xml', mimeType: 'text/xml', data: '<invoice/>', relationship: 'alternative',
            }] : [],
          };
          const actual = studio.renderDetailed(html, options);
          const expected = wasmEngine.renderDetailed(html, options);
          assert.equal(sha256(actual.pdf), sha256(expected.pdf), pdfStandard);
          assert.deepEqual(actual.warnings, expected.warnings);
          assert.deepEqual(studio.renderDetailed(html).pdf, baseline);
        }
        assert.throws(() => studio.renderDetailed(html, { scale: 2.1 }), /scale/);
        assert.throws(() => studio.renderDetailed(html, { images: [{ name: 'bad', data: new Uint8Array() }] }), /image/);
        assert.deepEqual(studio.renderDetailed(html).pdf, baseline);
      });

      for (const preset of PRESETS) {
        const rule = expectedPresetRules[preset.id];
        assert.ok(rule, `Unexpected preset id: ${preset.id}`);

        await test(`Preset [${preset.id}]: Native CLI === Wasm SDK SHA-256, xref, structure & UTF-8 text`, async () => {
          const html = preset.html;
          const inPath = join(workDir, `preset-${preset.id}.html`);
          const cliPdfPath = join(workDir, `preset-${preset.id}-cli.pdf`);
          writeFileSync(inPath, html, 'utf8');

          const activeCliFontArgs = rule.extraFonts ? allScriptCliFontArgs : cliFontArgs;

          // 1. Render via Native CLI
          const cliArgs = [
            inPath,
            ...activeCliFontArgs,
            '--page-size',
            preset.pageSize || 'A4',
            ...(preset.landscape ? ['--landscape'] : []),
            '-o',
            cliPdfPath,
            '--json',
          ];
          const cliRes = runCli(cliArgs, { encoding: 'utf8' });
          assert.equal(cliRes.status, 0, `CLI preset ${preset.id} failed: ${cliRes.stderr}`);
          const cliMeta = JSON.parse(cliRes.stdout.trim());
          const cliPdf = new Uint8Array(readFileSync(cliPdfPath));

          // 2. Render via Wasm SDK
          const wasmOpts = {
            pageSize: preset.pageSize || 'A4',
            landscape: Boolean(preset.landscape),
            ...(rule.extraFonts
              ? {
                  fonts: allScriptFonts.map((f) => ({
                    family: f.family,
                    weight: f.weight,
                    style: f.style,
                    data: f.data,
                  })),
                }
              : {}),
          };
          const wasmRes = wasmEngine.renderDetailed(html, wasmOpts);
          const wasmPdf = wasmRes.pdf;

          // 3. STRICT 100% cross-platform byte-for-byte SHA-256 match!
          const cliHash = sha256(cliPdf);
          const wasmHash = sha256(wasmPdf);
          assert.equal(
            cliHash,
            wasmHash,
            `Preset ${preset.id}: Native CLI (${cliPdf.byteLength}B ${cliHash.slice(0, 12)}) !== Wasm SDK (${wasmPdf.byteLength}B ${wasmHash.slice(0, 12)})`
          );

          // 4. Page count assertions
          assert.equal(cliMeta.pages, wasmRes.pageCount, `Preset ${preset.id}: CLI vs Wasm pageCount mismatch`);
          assert.ok(
            wasmRes.pageCount >= rule.minPages && wasmRes.pageCount <= rule.maxPages,
            `Preset ${preset.id}: expected ${rule.minPages}..${rule.maxPages} pages, got ${wasmRes.pageCount}`
          );

          // 5. Full PDF 1.7 structural + exact byte-offset xref check
          const { text } = assertValidPdf(wasmPdf, `preset:${preset.id}`);
          assert.ok(text.includes('/ToUnicode '), `Preset ${preset.id}: missing /ToUnicode CMap`);

          if (rule.outlines) {
            assert.ok(
              text.includes('/Outlines ') && text.includes('/Type /Outlines'),
              `Preset ${preset.id}: expected /Outlines bookmarks`
            );
          }
          if (rule.annots) {
            assert.ok(
              text.includes('/Annots [') && text.includes('/Subtype /Link'),
              `Preset ${preset.id}: expected /Annots links`
            );
            assert.ok(text.includes('/URI ('), `Preset ${preset.id}: expected external /URI link`);
            assert.ok(/\/Dest\s*\[/.test(text), `Preset ${preset.id}: expected internal #anchor /Dest link`);
          }

          // 6. Optional pdftotext UTF-8 extraction verification
          if (pdftotextAvailable) {
            const ptt = spawnSync('pdftotext', ['-enc', 'UTF-8', cliPdfPath, '-'], {
              encoding: 'utf8',
              timeout: 30_000,
              maxBuffer: 32 * 1024 * 1024,
            });
            assert.equal(ptt.status, 0, `pdftotext failed on ${preset.id}: ${ptt.stderr}`);
            const extracted = ptt.stdout;
            assert.ok(extracted.trim().length > 50, `pdftotext extracted too little text on ${preset.id}`);
            assert.ok(
              !extracted.includes('\uFFFD'),
              `Preset ${preset.id}: pdftotext output contains U+FFFD replacement character!`
            );

            if (preset.id === 'invoice') {
              for (const token of [
                'Northstar Cloud Inc.',
                'Helios Robotics Corp.',
                '$9,255.38',
                '€8,538.17',
                'NSC-2026-0842',
              ]) {
                assert.ok(
                  extracted.includes(token),
                  `Preset invoice: pdftotext missing expected token ${JSON.stringify(token)}`
                );
              }
            }
            if (preset.id === 'multilingual') {
              for (const token of [
                'ğüşiöçĞÜŞİÖÇ',
                '₺',
                '€',
                '£',
                '¥',
                'ÄÖÜäöüß',
                'ĄĆĘŁŃÓŚŹŻ',
              ]) {
                assert.ok(
                  extracted.includes(token),
                  `Preset multilingual: pdftotext missing expected UTF-8 token ${JSON.stringify(token)}`
                );
              }
            }
            if (preset.id === 'ticket') {
              for (const token of ['Elena Rostova', 'Zürich', 'BLOODCONF 2026']) {
                assert.ok(
                  extracted.includes(token),
                  `Preset ticket: pdftotext missing expected UTF-8 token ${JSON.stringify(token)}`
                );
              }
            }
            if (preset.id === 'spec') {
              for (const token of ['İlyas Akın', 'ğüşiöçĞÜŞİÖÇ', '₺']) {
                assert.ok(
                  extracted.includes(token),
                  `Preset spec: pdftotext missing expected UTF-8 token ${JSON.stringify(token)}`
                );
              }
            }
            if (preset.id === 'rtl-arabic') {
              for (const token of ['الحمد لله رب العالمين', 'فاتورة', 'INV-2026-0842']) {
                assert.ok(
                  extracted.includes(token),
                  `Preset rtl-arabic: pdftotext missing expected logical-order token ${JSON.stringify(token)}`
                );
              }
            }
            if (preset.id === 'world-scripts') {
              for (const token of ['العربية', 'עברית', 'Ελληνικά', 'Русский', '日本語', '한국어']) {
                assert.ok(
                  extracted.includes(token),
                  `Preset world-scripts: pdftotext missing expected script token ${JSON.stringify(token)}`
                );
              }
            }
            if (preset.id === 'gcpm') {
              for (const token of [
                'AUTOMATIC TABLE OF CONTENTS',
                'RTL BiDi Leader',
                'Footnotes & Dynamic Bottom Areas',
                'Inline Footnotes, Per-Page Reset & Bookmarks',
                'CSS GCPM Level 3 Reference Matrix',
                '@page :nth(2)',
                ':nth(1 of dense-notes)',
                'Compact note A.',
                'Compact note B.',
                'odd · :nth(2n+1)',
                '§ C · CSS GCPM Level 3 Reference Matrix [W3C]',
                'Page 4 of 4',
              ]) {
                assert.ok(
                  extracted.includes(token),
                  `Preset gcpm: pdftotext missing expected GCPM token ${JSON.stringify(token)}`
                );
              }
            }
          }

          console.log(
            `        (${wasmRes.pageCount}p, ${(wasmPdf.byteLength / 1024).toFixed(1)} KiB, CLI===Wasm sha256=${cliHash.slice(0, 12)}, CLI ${cliMeta.render_ms}ms / Wasm ${wasmRes.renderMs.toFixed(1)}ms)`
          );
        });
      }
    } finally {
      wasmEngine.dispose();
    }

    // ========================================================================
    // PART 2B: Wave 2 HTML5 + CSS3 Kitchen-Sink Conformance E2E Test
    // ========================================================================
    const ksOutFlagIdx = process.argv.indexOf('--write-kitchen-sink');
    const ksExportPath =
      ksOutFlagIdx !== -1 && process.argv[ksOutFlagIdx + 1]
        ? resolve(process.argv[ksOutFlagIdx + 1])
        : null;

    await test('Conformance [kitchen-sink]: HTML5 + CSS3 full feature matrix (CLI === Wasm SHA-256, mixed @page, UTF-8)', async () => {
      const ksHtml = buildKitchenSinkHtml();
      const ksInPath = join(workDir, 'kitchen-sink.html');
      const ksCliPdfPath = join(workDir, 'kitchen-sink-cli.pdf');
      writeFileSync(ksInPath, ksHtml, 'utf8');

      const cliFontArgs = bundledFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const cliRes = runCli([ksInPath, ...cliFontArgs, '-o', ksCliPdfPath, '--json'], { encoding: 'utf8' });
      assert.equal(cliRes.status, 0, `Kitchen-sink CLI render failed: ${cliRes.stderr}`);
      const cliMeta = JSON.parse(cliRes.stdout.trim());
      const cliPdf = new Uint8Array(readFileSync(ksCliPdfPath));

      const ksEngine = await createEngine(distWasmPath);
      let wasmRes;
      try {
        for (const f of bundledFonts) {
          ksEngine.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
        }
        wasmRes = ksEngine.renderDetailed(ksHtml);
      } finally {
        ksEngine.dispose();
      }
      const wasmPdf = wasmRes.pdf;

      // 1. 100% Native CLI === Wasm SDK byte-for-byte SHA-256 match
      const cliHash = sha256(cliPdf);
      const wasmHash = sha256(wasmPdf);
      assert.equal(
        cliHash,
        wasmHash,
        `Kitchen-sink CLI (${cliPdf.byteLength}B) !== Wasm (${wasmPdf.byteLength}B)`
      );

      // 2. Valid PDF 1.7 + exact byte-offset xref
      const { text } = assertValidPdf(wasmPdf, 'kitchen-sink');
      assert.equal(cliMeta.pages, wasmRes.pageCount);
      assert.ok(wasmRes.pageCount >= 3, `Expected >= 3 pages (2 portrait + 1 named landscape), got ${wasmRes.pageCount}`);

      // 3. Verify mixed Portrait A4 & Named Landscape A4 /MediaBox in the same document!
      const boxes = extractMediaBoxes(wasmPdf);
      assert.equal(boxes.length, wasmRes.pageCount);
      const hasPortrait = boxes.some((b) => Math.abs(b[2] - 595.28) < 0.5 && Math.abs(b[3] - 841.89) < 0.5);
      const hasLandscape = boxes.some((b) => Math.abs(b[2] - 841.89) < 0.5 && Math.abs(b[3] - 595.28) < 0.5);
      assert.ok(hasPortrait, 'Kitchen-sink must contain portrait A4 pages');
      assert.ok(hasLandscape, 'Kitchen-sink named @page wide-appendix must emit landscape A4 MediaBox');

      // 4. Verify Wave 2 PDF primitives emitted
      assert.ok(text.includes('/ShadingType 3'), 'Expected /ShadingType 3 for CSS/SVG radial-gradient');
      assert.ok(text.includes('/ShadingType 2'), 'Expected /ShadingType 2 for repeating-linear-gradient');
      assert.ok(text.includes('/Subtype /Image'), 'Expected /Subtype /Image for background-image & object-fit PNG');
      assert.ok(text.includes('/ToUnicode '), 'Expected /ToUnicode CMap for embedded UTF-8 fonts');

      // 5. Verify pdftotext UTF-8 extraction when available
      if (pdftotextAvailable) {
        const ptt = spawnSync('pdftotext', ['-enc', 'UTF-8', ksCliPdfPath, '-'], {
          encoding: 'utf8',
          timeout: 30_000,
        });
        assert.equal(ptt.status, 0, `pdftotext failed on kitchen-sink: ${ptt.stderr}`);
        const extracted = ptt.stdout;
        assert.ok(!extracted.includes('\uFFFD'), 'Kitchen-sink pdftotext contains U+FFFD');

        // Verify Turkish lang="tr" case folding, counters, open details, legend, captions, running string-set header
        for (const expectedTok of [
          'İSTANBUL',
          'ığdır',
          'Step 1:',
          'Step 2:',
          'Step 3:',
          'Open Disclosure Panel',
          'HTML5 Print Form Controls',
          'Top Caption Table',
          'Bottom Caption Table',
          '4. Named Landscape @page Appendix',
          'İlyas Akın',
        ]) {
          assert.ok(
            extracted.includes(expectedTok),
            `Kitchen-sink pdftotext missing expected token: ${JSON.stringify(expectedTok)}`
          );
        }

        // Hidden <input type="hidden"> and collapsed <details> body MUST NOT appear
        assert.ok(
          !extracted.includes('HIDDEN_INPUT_VALUE_MUST_NOT_APPEAR'),
          'Hidden <input type="hidden"> leaked into rendered PDF text!'
        );
        assert.ok(
          !extracted.includes('COLLAPSED_SECRET_BODY_MUST_STAY_HIDDEN'),
          'Collapsed <details> body leaked into rendered PDF text!'
        );
      }

      if (ksExportPath) {
        writeFileSync(ksExportPath, cliPdf);
      }

      console.log(
        `        (${wasmRes.pageCount}p [Portrait+Landscape], ${(wasmPdf.byteLength / 1024).toFixed(1)} KiB, CLI===Wasm sha256=${cliHash.slice(0, 12)}, CLI ${cliMeta.render_ms}ms / Wasm ${wasmRes.renderMs.toFixed(1)}ms)`
      );
    });

    // ========================================================================
    // PART 2C: P0 Deeply-Nested DOM (Wasm) & P2 Multi-Page Bare-Font CLI===Wasm Determinism
    // ========================================================================
    await test('Wasm robustness: deeply nested <div> (depth = 32, 120, 500) renders without trapping', async () => {
      const depthEngine = await createEngine(distWasmPath);
      try {
        for (const depth of [32, 120, 500]) {
          const html = `<!doctype html><html><body>${'<div>'.repeat(depth)}<p>DEPTH_E2E_${depth}</p>${'</div>'.repeat(depth)}</body></html>`;
          const res = depthEngine.renderDetailed(html, { pageSize: 'A4' });
          assertValidPdf(res.pdf, `Wasm depth=${depth}`);
          assert.ok(res.pageCount >= 1);
        }
      } finally {
        depthEngine.dispose();
      }
    });

    await test('Regression [overflow-wrap: break-word]: 200+ char unbroken URL wraps cleanly inside 320px box', async () => {
      const longUrl =
        'https://api.example.invalid/v2/webhooks/delivery/' +
        'a1b2c3d4e5f6'.repeat(14) +
        '?sig=deadbeef';
      const html = `<!doctype html><html><head><style>
        @page { size: A4; margin: 14mm; }
        body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; line-height: 1.4; margin: 0; }
        .box { width: 320px; border: 1px solid #be123c; padding: 8px; overflow-wrap: break-word; }
      </style></head><body><div class="box">${longUrl}</div></body></html>`;

      const inPath = join(workDir, 'break-word.html');
      const cliOut = join(workDir, 'break-word-cli.pdf');
      writeFileSync(inPath, html, 'utf8');

      const cliFontArgs = bundledFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const cliRes = runCli([inPath, ...cliFontArgs, '-o', cliOut], { encoding: 'utf8' });
      assert.equal(cliRes.status, 0, `break-word CLI failed: ${cliRes.stderr}`);
      const cliPdf = new Uint8Array(readFileSync(cliOut));

      const bwEngine = await createEngine(distWasmPath);
      let wasmPdf;
      try {
        for (const f of bundledFonts) {
          bwEngine.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
        }
        wasmPdf = bwEngine.render(html);
      } finally {
        bwEngine.dispose();
      }

      assertValidPdf(wasmPdf, 'overflow-wrap: break-word');
      assert.equal(sha256(cliPdf), sha256(wasmPdf), 'break-word CLI === Wasm SHA-256 mismatch');

      // Inspect the decompressed PDF page content stream to verify multi-line wrapping inside the 320px (240pt) box
      const pdfTxt = latin1.decode(wasmPdf);
      const cMatch = /\/Contents\s+(\d+)\s+0\s+R/.exec(pdfTxt);
      assert.ok(cMatch, 'break-word PDF missing /Contents stream');
      const objIdx = pdfTxt.indexOf(`${cMatch[1]} 0 obj`);
      assert.ok(objIdx >= 0, 'break-word PDF missing content object');
      const streamStart = pdfTxt.indexOf('\nstream\n', objIdx) + '\nstream\n'.length;
      const streamEnd = pdfTxt.indexOf('\nendstream', streamStart);
      assert.ok(streamEnd > streamStart, 'break-word PDF malformed stream bounds');
      const contentStream = inflateSync(wasmPdf.subarray(streamStart, streamEnd)).toString('latin1');

      // 1. Verify >= 4 distinct text baseline Y positions (`1 0 0 1 <x> <y> Tm` and relative `<dx> <dy> Td`)
      const ySet = new Set();
      const xVals = [];
      let curX = 0;
      let curY = 0;
      for (const m of contentStream.matchAll(/(?:1 0 0 1 ([-\d.]+) ([-\d.]+) Tm|([-\d.]+) ([-\d.]+) Td)/g)) {
        if (m[1] !== undefined) {
          curX = Number(m[1]);
          curY = Number(m[2]);
        } else {
          curX += Number(m[3]);
          curY += Number(m[4]);
        }
        xVals.push(curX);
        ySet.add(curY.toFixed(2));
      }
      assert.ok(
        ySet.size >= 4,
        `overflow-wrap: break-word failed to wrap 230-char URL inside 320px box: only ${ySet.size} text line(s) emitted`
      );
      // Every line must start within the 320px box (margin 14mm = 39.69pt + border/padding <= 60pt)
      for (const x of xVals) {
        assert.ok(x >= 39 && x <= 60, `unexpected wrapped line X origin ${x}pt outside 320px box`);
      }

      // 2. Verify no single TJ/Tj text run exceeds 80 glyphs (unwrapped URL would emit ~230 glyphs on 1 line)
      const textRuns = [...contentStream.matchAll(/(?:\[([^\]]+)\]\s*TJ|<([0-9A-Fa-f]+)>\s*Tj)/g)];
      assert.ok(textRuns.length >= 4, `expected >= 4 TJ/Tj text runs for wrapped URL, got ${textRuns.length}`);
      for (const run of textRuns) {
        let glyphs = 0;
        if (run[1] !== undefined) {
          for (const hex of run[1].matchAll(/<([0-9A-Fa-f]+)>/g)) {
            glyphs += hex[1].length / 4;
          }
        } else if (run[2] !== undefined) {
          glyphs = run[2].length / 4;
        }
        assert.ok(
          glyphs > 0 && glyphs <= 80,
          `wrapped line emitted ${glyphs} glyphs (expected <= 80 glyphs per line inside 320px box)`
        );
      }

      // 3. Verify the bordered box rectangle expanded vertically to enclose all wrapped lines (height >= 48pt vs ~24pt unwrapped)
      const rectMatches = [...contentStream.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re/g)];
      const boxRect = rectMatches.find((m) => Number(m[3]) >= 240 && Number(m[3]) <= 265);
      assert.ok(boxRect, 'expected 320px (+padding/border) box rectangle in content stream');
      const boxHeightPt = Number(boxRect[4]);
      assert.ok(
        boxHeightPt >= 48,
        `320px break-word box height is only ${boxHeightPt}pt (expected >= 48pt for >= 4 wrapped lines)`
      );

      // 4. Verify pdftotext recovers URL start and end cleanly without U+FFFD
      if (pdftotextAvailable) {
        const ptt = spawnSync('pdftotext', ['-enc', 'UTF-8', cliOut, '-'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        assert.equal(ptt.status, 0, `pdftotext failed on break-word PDF: ${ptt.stderr}`);
        const flat = ptt.stdout.replace(/\s+/g, '');
        assert.ok(!ptt.stdout.includes('\uFFFD'), 'break-word pdftotext contains U+FFFD');
        assert.ok(flat.includes('https://api.example.invalid/v2/webhooks/delivery/'), 'missing URL prefix');
        assert.ok(flat.includes('?sig=deadbeef'), 'missing URL suffix');
      }
    });

    await test('Determinism [multi-page contract+ledger]: bare CLI --font === named CLI --font === Wasm (style & italic alias)', async () => {
      const ledgerRows = [];
      for (let i = 1; i <= 55; i++) {
        const cls = i % 15 === 1 ? ' class="grp"' : '';
        ledgerRows.push(
          `<tr${cls}><td class="mono">TX-2026${String(i).padStart(3, '0')}</td><td><em>Contract Clause ${i} — İstanbul</em></td><td><strong>₺${(i * 1245.5).toFixed(2)}</strong></td></tr>`
        );
      }
      const multiHtml = `<!doctype html><html><head><style>
        @page {
          size: A4;
          margin: 18mm 15mm 18mm 15mm;
          @top-left { content: "MASTER SERVICES AGREEMENT"; font-family: "IBM Plex Mono"; font-size: 7.5pt; color: #475569; }
          @bottom-right { content: "Page " counter(page) " of " counter(pages); font-family: "IBM Plex Mono"; font-size: 7.5pt; }
        }
        body { font-family: "IBM Plex Sans", sans-serif; font-size: 9pt; color: #0f172a; margin: 0; }
        .mono { font-family: "IBM Plex Mono", monospace; }
        blockquote { font-style: italic; border-left: 2pt solid #c8102e; padding-left: 8pt; margin: 8pt 0; }
        table { width: 100%; border-collapse: collapse; margin-top: 8pt; }
        th, td { border: 0.75pt solid #cbd5e1; padding: 4pt 6pt; text-align: left; }
        th { background-color: #0f172a; color: #ffffff; }
        tr.grp { break-after: avoid; background-color: #f1f5f9; font-weight: 700; }
      </style></head><body>
        <h1>Master Services Agreement &amp; Financial Ledger</h1>
        <blockquote>Executed by İlyas Akın &amp; Selin Öztürk — ğüşiöçĞÜŞİÖÇ · ₺ · €</blockquote>
        <table>
          <thead><tr><th>ID</th><th>Description (Italic)</th><th>Amount (Bold)</th></tr></thead>
          <tbody>${ledgerRows.join('\n')}</tbody>
        </table>
      </body></html>`;

      const inPath = join(workDir, 'multipage-det.html');
      const bareCliOut = join(workDir, 'multipage-bare-cli.pdf');
      const namedCliOut = join(workDir, 'multipage-named-cli.pdf');
      writeFileSync(inPath, multiHtml, 'utf8');

      // 1. CLI with bare `--font /path/to/file.ttf` (no Family= prefix)
      const bareFontArgs = bundledFonts.flatMap((f) => ['--font', f.path]);
      const rBare = runCli([inPath, ...bareFontArgs, '-o', bareCliOut], { encoding: 'utf8' });
      assert.equal(rBare.status, 0, `bare --font CLI failed: ${rBare.stderr}`);
      const bareCliPdf = new Uint8Array(readFileSync(bareCliOut));

      // 2. CLI with named `--font Family=/path/to/file.ttf`
      const namedFontArgs = bundledFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const rNamed = runCli([inPath, ...namedFontArgs, '-o', namedCliOut], { encoding: 'utf8' });
      assert.equal(rNamed.status, 0, `named --font CLI failed: ${rNamed.stderr}`);
      const namedCliPdf = new Uint8Array(readFileSync(namedCliOut));

      // 3. Wasm with `style: 'italic'`
      const eStyle = await createEngine(distWasmPath);
      let wasmStyleRes;
      try {
        for (const f of bundledFonts) {
          eStyle.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
        }
        wasmStyleRes = eStyle.renderDetailed(multiHtml);
      } finally {
        eStyle.dispose();
      }

      // 4. Wasm with backwards-compatible boolean `italic: true`
      const eAlias = await createEngine(distWasmPath);
      let wasmAliasRes;
      try {
        for (const f of bundledFonts) {
          eAlias.registerFont({ family: f.family, weight: f.weight, italic: f.style === 'italic', data: f.data });
        }
        wasmAliasRes = eAlias.renderDetailed(multiHtml);
      } finally {
        eAlias.dispose();
      }

      assertValidPdf(bareCliPdf, 'multipage bare CLI');
      assert.ok(wasmStyleRes.pageCount >= 2, `expected multi-page PDF, got ${wasmStyleRes.pageCount} pages`);

      const hBare = sha256(bareCliPdf);
      const hNamed = sha256(namedCliPdf);
      const hWasmStyle = sha256(wasmStyleRes.pdf);
      const hWasmAlias = sha256(wasmAliasRes.pdf);

      assert.equal(hBare, hNamed, 'bare --font CLI must match named --font CLI byte-for-byte');
      assert.equal(hBare, hWasmStyle, 'bare --font CLI must match Wasm SDK (style) byte-for-byte');
      assert.equal(hWasmAlias, hWasmStyle, 'Wasm SDK (italic: true alias) must match Wasm SDK (style) byte-for-byte');

      console.log(
        `        (${wasmStyleRes.pageCount}p, ${(bareCliPdf.byteLength / 1024).toFixed(1)} KiB, bareCLI===namedCLI===wasmStyle===wasmAlias sha256=${hBare.slice(0, 12)})`
      );
    });

    // ========================================================================
    // PART 2D: Constant-Memory O(1) Gate (<= 10 MiB) on 51p / 101p / 1,001p
    // ========================================================================
    await test('Memory Gate [stress50 / stress100 / stress1000]: Native CLI RSS <= 10 MiB (51p/101p/1,001p) & Wasm <= 10 MiB (51p/101p)', async () => {
      const BUDGET_BYTES = 10 * 1024 * 1024; // 10,485,760 bytes (10 MiB)
      const stress50 = PRESETS.find((p) => p.id === 'stress50');
      const stress100 = PRESETS.find((p) => p.id === 'stress100');
      assert.ok(stress50, 'Missing stress50 preset');
      assert.ok(stress100, 'Missing stress100 preset');

      // Generate synthetic 1,001-page (43,000-row, ~9.6 MiB HTML) workload from stress100
      const tbodyStart = stress100.html.indexOf('<tbody>') + '<tbody>'.length;
      const tbodyEnd = stress100.html.indexOf('</tbody>');
      assert.ok(tbodyStart > 7 && tbodyEnd > tbodyStart, 'stress100 missing <tbody>');
      const stress1000Html =
        stress100.html.slice(0, tbodyStart) +
        stress100.html.slice(tbodyStart, tbodyEnd).repeat(10) +
        stress100.html.slice(tbodyEnd);

      // 1. Wasm Peak Linear Memory (fresh instance + all 5 IBM Plex TTFs on stress50 & stress100)
      const wasmPeaks = {};
      for (const [label, html, minPages] of [
        ['stress50', stress50.html, 50],
        ['stress100', stress100.html, 100],
      ]) {
        const memEngine = await createEngine(distWasmPath);
        try {
          for (const f of bundledFonts) {
            memEngine.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
          }
          const res = memEngine.renderDetailed(html, { pageSize: 'A4' });
          assert.ok(res.pageCount >= minPages, `${label} expected >= ${minPages} pages, got ${res.pageCount}`);
          const peakBytes = memEngine._e.memory.buffer.byteLength;
          wasmPeaks[label] = peakBytes;
          assert.ok(
            peakBytes <= BUDGET_BYTES,
            `Wasm ${label} peak linear memory ${(peakBytes / 1048576).toFixed(2)} MiB (${peakBytes} B) exceeds 10.00 MiB budget`
          );
        } finally {
          memEngine.dispose();
        }
      }

      // 2. Native CLI Peak RSS across 51p, 101p, AND 1,001p (`<= 10.00 MiB` constant O(1) memory!)
      const isMac = platform() === 'darwin';
      const cliFontArgs = bundledFonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const timeBin = existsSync('/usr/bin/time') ? '/usr/bin/time' : null;
      const cliRssSummary = [];

      for (const [label, html, minPages] of [
        ['stress50', stress50.html, 50],
        ['stress100', stress100.html, 100],
        ['stress1000', stress1000Html, 1000],
      ]) {
        const inPath = join(workDir, `mem-gate-${label}.html`);
        const outPath = join(workDir, `mem-gate-${label}.pdf`);
        writeFileSync(inPath, html, 'utf8');

        if (timeBin && (isMac || platform() === 'linux')) {
          const timeArgs = [
            isMac ? '-l' : '-v',
            nativeBin,
            inPath,
            ...cliFontArgs,
            '-o',
            outPath,
            '--json',
          ];
          const r = spawnSync(timeBin, timeArgs, {
            cwd: repoRoot,
            encoding: 'utf8',
            timeout: 120_000,
            maxBuffer: 16 * 1024 * 1024,
          });
          assert.equal(r.status, 0, `Memory-gate CLI ${label} failed: ${r.stderr}`);
          const meta = JSON.parse(r.stdout.trim());
          assert.ok(meta.pages >= minPages, `CLI ${label} expected >= ${minPages} pages, got ${meta.pages}`);

          let cliRssBytes = null;
          if (isMac) {
            const m = /(\d+)\s+maximum resident set size/.exec(r.stderr);
            if (m) cliRssBytes = Number(m[1]);
          } else {
            const m = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(r.stderr);
            if (m) cliRssBytes = Number(m[1]) * 1024;
          }
          assert.ok(cliRssBytes && cliRssBytes > 0, `Could not parse Native CLI Peak RSS for ${label}`);
          assert.ok(
            cliRssBytes <= BUDGET_BYTES,
            `Native CLI ${label} (${meta.pages}p) peak RSS ${(cliRssBytes / 1048576).toFixed(2)} MiB (${cliRssBytes} B) exceeds 10.00 MiB budget`
          );
          cliRssSummary.push(`${label}=${(cliRssBytes / 1048576).toFixed(2)} MiB (${meta.pages}p, ${meta.render_ms}ms)`);
        }
      }

      console.log(
        `        (CLI RSS: ${cliRssSummary.join(', ')}; Wasm: stress50=${(wasmPeaks.stress50 / 1048576).toFixed(2)} MiB, stress100=${(wasmPeaks.stress100 / 1048576).toFixed(2)} MiB)`
      );
    });

    await test('Regression [GH #11]: Quranic/Arabic/Hebrew/BiDi logical extraction (pdftotext/-layout/-raw) & CLI === Wasm SHA-256', async () => {
      const gh11Html = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 18mm; }
  body { font-family: "Noto Sans Arabic", "IBM Plex Sans", sans-serif; font-size: 14pt; line-height: 2.0; direction: rtl; text-align: right; color: #111; }
  .he { font-family: "Noto Sans Hebrew", "IBM Plex Sans", sans-serif; }
  .ltr { direction: ltr; text-align: left; }
</style></head><body>
  <p>يسٓ ﴿١﴾ وَٱلْقُرْءَانِ ٱلْحَكِيمِ ﴿٢﴾ إِنَّكَ لَمِنَ ٱلْمُرْسَلِينَ ﴿٣﴾</p>
  <p>بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ ﴿١﴾ ٱلْحَمْدُ لِلَّهِ رَبِّ ٱلْعَٰلَمِينَ ﴿٢﴾ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ ﴿٣﴾ مَٰلِكِ يَوْمِ ٱلدِّينِ ﴿٤﴾ إِيَّاكَ نَعْبُدُ وَإِيَّاكَ نَسْتَعِينُ ﴿٥﴾ ٱهْدِنَا ٱلصِّرَٰطَ ٱلْمُسْتَقِيمَ ﴿٦﴾</p>
  <p class="he">שָׁלוֹם עוֹלָם 2026</p>
  <p>مرحبا World 123 (test)</p>
</body></html>`;

      const gh11Fonts = [
        ...bundledFonts.filter((f) => f.family === 'IBM Plex Sans' && f.weight === 400 && f.style === 'normal'),
        ...scriptFonts.filter((f) => (f.family === 'Noto Sans Arabic' || f.family === 'Noto Sans Hebrew') && f.weight === 400),
      ];
      const inPath = join(workDir, 'gh11-quran.html');
      const cliOut = join(workDir, 'gh11-quran-cli.pdf');
      writeFileSync(inPath, gh11Html, 'utf8');

      const cliFontArgs = gh11Fonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const cliRes = runCli([inPath, ...cliFontArgs, '-o', cliOut, '--json'], { encoding: 'utf8' });
      assert.equal(cliRes.status, 0, `GH #11 CLI failed: ${cliRes.stderr}`);
      const cliMeta = JSON.parse(cliRes.stdout.trim());
      const cliPdf = new Uint8Array(readFileSync(cliOut));

      const gh11Engine = await createEngine(distWasmPath);
      let wasmRes;
      try {
        for (const f of gh11Fonts) {
          gh11Engine.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
        }
        wasmRes = gh11Engine.renderDetailed(gh11Html);
      } finally {
        gh11Engine.dispose();
      }
      const wasmPdf = wasmRes.pdf;

      // 1. Strict CLI === Wasm SHA-256 bit-identity
      const cliHash = sha256(cliPdf);
      const wasmHash = sha256(wasmPdf);
      assert.equal(cliHash, wasmHash, `GH #11 CLI (${cliPdf.byteLength}B) !== Wasm (${wasmPdf.byteLength}B)`);

      // 2. Valid PDF 1.7 + /ToUnicode + zero Ts mark-shift fragmentation
      const { text } = assertValidPdf(wasmPdf, 'GH #11 Quranic/RTL');
      assert.equal(cliMeta.pages, wasmRes.pageCount);
      assert.ok(text.includes('/ToUnicode '), 'GH #11 missing /ToUnicode CMap');

      const cMatch = /\/Contents\s+(\d+)\s+0\s+R/.exec(text);
      assert.ok(cMatch, 'GH #11 missing /Contents stream');
      const objIdx = text.indexOf(`${cMatch[1]} 0 obj`);
      const sStart = text.indexOf('\nstream\n', objIdx) + '\nstream\n'.length;
      const sEnd = text.indexOf('\nendstream', sStart);
      const streamTxt = inflateSync(wasmPdf.subarray(sStart, sEnd)).toString('latin1');
      assert.ok(!/\bTs\b/.test(streamTxt), 'GH #11 content stream must not emit Ts mark shifts');

      // 3. Verify pdftotext (default, -layout, -raw) when on PATH
      if (pdftotextAvailable) {
        const stripBidi = (s) => s.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g, '').normalize('NFC');
        for (const [mode, extraArgs] of [['default', []], ['-layout', ['-layout']]]) {
          const ptt = spawnSync('pdftotext', ['-enc', 'UTF-8', ...extraArgs, cliOut, '-'], {
            encoding: 'utf8',
            timeout: 15_000,
          });
          assert.equal(ptt.status, 0, `GH #11 pdftotext ${mode} failed: ${ptt.stderr}`);
          assert.ok(!ptt.stdout.includes('\uFFFD'), `GH #11 pdftotext ${mode} contains U+FFFD`);
          const clean = stripBidi(ptt.stdout);

          for (const w of [
            'يسٓ',
            'وَٱلْقُرْءَانِ',
            'ٱلْحَكِيمِ',
            'إِنَّكَ',
            'لَمِنَ',
            'ٱلْمُرْسَلِينَ',
            'بِسْمِ',
            'ٱللَّهِ',
            'ٱلرَّحْمَٰنِ',
            'ٱلرَّحِيمِ',
            'إِيَّاكَ',
            'نَسْتَعِينُ',
            'ٱلْمُسْتَقِيمَ',
            'שָׁלוֹם',
            'עוֹלָם',
            '2026',
            'مرحبا',
            'World 123',
            'test',
          ]) {
            assert.ok(
              clean.includes(w.normalize('NFC')),
              `GH #11 pdftotext ${mode} missing logical word ${JSON.stringify(w)}`
            );
          }

          // Strict logical reading order for Ya-Sin 1..3 + ayah markers ١..٣
          const ordered = ['يسٓ', '١', 'وَٱلْقُرْءَانِ', 'ٱلْحَكِيمِ', '٢', 'إِنَّكَ', 'لَمِنَ', 'ٱلْمُرْسَلِينَ', '٣'];
          let prev = -1;
          for (const tok of ordered) {
            const pos = clean.indexOf(tok.normalize('NFC'), prev + 1);
            assert.ok(pos > prev, `GH #11 ${mode}: ${JSON.stringify(tok)} out of logical order`);
            prev = pos;
          }
          assert.ok(!clean.includes('َوٱ') && !clean.includes('ِإ'), `GH #11 ${mode}: detached diacritic detected`);
        }

        const pttRaw = spawnSync('pdftotext', ['-enc', 'UTF-8', '-raw', cliOut, '-'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        assert.equal(pttRaw.status, 0, `GH #11 pdftotext -raw failed: ${pttRaw.stderr}`);
        assert.ok(!pttRaw.stdout.includes('\uFFFD'), 'GH #11 pdftotext -raw contains U+FFFD');
        const cleanRaw = stripBidi(pttRaw.stdout);
        for (const tok of ['مرحبا', 'World 123 (test)', '2026', '١', '٢', '٣', '﴿', '﴾']) {
          assert.ok(cleanRaw.includes(tok), `GH #11 pdftotext -raw missing ${JSON.stringify(tok)}`);
        }
      }

      console.log(
        `        (${wasmRes.pageCount}p, ${(wasmPdf.byteLength / 1024).toFixed(1)} KiB, CLI===Wasm sha256=${cliHash.slice(0, 12)}, CLI ${cliMeta.render_ms}ms / Wasm ${wasmRes.renderMs.toFixed(1)}ms)`
      );
    });

    await test('Regression [GH #13]: Table/row/cell explicit height acts as minimum (zero overlap) & CLI === Wasm SHA-256', async () => {
      const gh13Html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 20mm; }
  body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; }
</style></head><body>
  <table style="border-collapse:collapse;width:400px">
    <tr style="height:6pt">
      <td style="border:1pt solid black;height:6pt">line one<br>line two<br>line three</td>
      <td style="border:1pt solid black;height:6pt">B</td>
    </tr>
    <tr>
      <td colspan="2" style="border:1pt solid black">This row should start below "line three".</td>
    </tr>
  </table>
</body></html>`;

      const fonts = bundledFonts.filter((f) => f.family === 'IBM Plex Sans' && f.style === 'normal');
      const inPath = join(workDir, 'gh13.html');
      const cliOut = join(workDir, 'gh13-cli.pdf');
      writeFileSync(inPath, gh13Html, 'utf8');

      const cliFontArgs = fonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const cliRes = runCli([inPath, ...cliFontArgs, '-o', cliOut, '--json'], { encoding: 'utf8' });
      assert.equal(cliRes.status, 0, `GH #13 CLI failed: ${cliRes.stderr}`);
      const cliMeta = JSON.parse(cliRes.stdout.trim());
      const cliPdf = new Uint8Array(readFileSync(cliOut));

      const eng = await createEngine(distWasmPath);
      let wasmRes;
      try {
        for (const f of fonts) eng.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
        wasmRes = eng.renderDetailed(gh13Html);
      } finally {
        eng.dispose();
      }
      assertValidPdf(cliPdf, 'GH #13 CLI');
      assertValidPdf(wasmRes.pdf, 'GH #13 Wasm');
      assert.equal(sha256(cliPdf), sha256(wasmRes.pdf), 'GH #13 CLI !== Wasm SHA-256');
      assert.equal(cliMeta.pages, 1);
      assert.equal(wasmRes.pageCount, 1);

      if (pdftotextAvailable) {
        const ptt = spawnSync('pdftotext', ['-layout', cliOut, '-'], { encoding: 'utf8', timeout: 15_000 });
        assert.equal(ptt.status, 0, `GH #13 pdftotext failed: ${ptt.stderr}`);
        const lines = ptt.stdout.split(/\r?\n/);
        const l1 = lines.findIndex((l) => l.includes('line one'));
        const l2 = lines.findIndex((l) => l.includes('line two'));
        const l3 = lines.findIndex((l) => l.includes('line three'));
        const lNext = lines.findIndex((l) => l.includes('This row should start below "line three".'));
        assert.ok(l1 >= 0 && l2 > l1 && l3 > l2 && lNext > l3, `GH #13 row overlap detected:\n${ptt.stdout}`);
      }
      console.log(`        (1p, CLI===Wasm sha256=${sha256(cliPdf).slice(0, 12)})`);
    });

    await test('Regression [GH #12]: Multi-page table row/cell fragmentation (3p 30-para, multi-col, thead) & CLI === Wasm SHA-256', async () => {
      const makeParas = (n, prefix) =>
        Array.from(
          { length: n },
          (_, i) =>
            `<p style="margin:0 0 8pt 0"><b>${prefix}${i + 1}:</b> Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.</p>`
        ).join('\n');

      const cases = [
        {
          id: 'gh12-repro-a',
          expectedPages: 3,
          html: `<!doctype html><html><head><meta charset="utf-8"><style>
            @page { size: A4; margin: 20mm; }
            body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; }
          </style></head><body>
            <table style="border-collapse:collapse;width:100%">
              <tr><td style="border:1pt solid black;padding:6pt">${makeParas(30, 'P')}</td></tr>
            </table>
          </body></html>`,
        },
        {
          id: 'gh12-repro-b',
          expectedPages: 3,
          html: `<!doctype html><html><head><meta charset="utf-8"><style>
            @page { size: A4; margin: 20mm; }
            body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; }
          </style></head><body>
            <table style="border-collapse:collapse;width:100%">
              <tr>
                <td style="border:1pt solid black;padding:6pt;width:65%;vertical-align:top">${makeParas(30, 'C1-')}</td>
                <td style="border:1pt solid black;padding:6pt;width:35%;vertical-align:top">${makeParas(2, 'C2-')}</td>
              </tr>
            </table>
          </body></html>`,
        },
        {
          id: 'gh12-repro-c',
          expectedPages: 3,
          html: `<!doctype html><html><head><meta charset="utf-8"><style>
            @page { size: A4; margin: 20mm; }
            body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; }
          </style></head><body>
            <table style="border-collapse:collapse;width:100%">
              <thead><tr>
                <th style="border:1pt solid black;padding:6pt;background-color:#dbeafe;text-align:left">Header Col 1</th>
                <th style="border:1pt solid black;padding:6pt;background-color:#dbeafe;text-align:left">Header Col 2</th>
              </tr></thead>
              <tbody>
                <tr>
                  <td style="border:1pt solid black;padding:6pt;background-color:#fef3c7;width:65%;vertical-align:top">${makeParas(30, 'CC-')}</td>
                  <td style="border:1pt solid black;padding:6pt;background-color:#dcfce7;width:35%;vertical-align:top">${makeParas(4, 'CR-')}</td>
                </tr>
                <tr>
                  <td style="border:1pt solid black;padding:6pt">Row 2 Col 1</td>
                  <td style="border:1pt solid black;padding:6pt">Row 2 Col 2</td>
                </tr>
              </tbody>
            </table>
          </body></html>`,
        },
      ];

      const fonts = bundledFonts.filter((f) => f.family === 'IBM Plex Sans' && f.style === 'normal');
      const cliFontArgs = fonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const eng = await createEngine(distWasmPath);
      const hashes = [];
      try {
        for (const f of fonts) eng.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });

        for (const c of cases) {
          const inPath = join(workDir, `${c.id}.html`);
          const cliOut = join(workDir, `${c.id}-cli.pdf`);
          writeFileSync(inPath, c.html, 'utf8');

          const cliRes = runCli([inPath, ...cliFontArgs, '-o', cliOut, '--json'], { encoding: 'utf8' });
          assert.equal(cliRes.status, 0, `${c.id} CLI failed: ${cliRes.stderr}`);
          const cliMeta = JSON.parse(cliRes.stdout.trim());
          const cliPdf = new Uint8Array(readFileSync(cliOut));
          const wasmRes = eng.renderDetailed(c.html);

          assertValidPdf(cliPdf, `${c.id} CLI`);
          assertValidPdf(wasmRes.pdf, `${c.id} Wasm`);
          assert.equal(sha256(cliPdf), sha256(wasmRes.pdf), `${c.id} CLI !== Wasm SHA-256`);
          assert.equal(cliMeta.pages, c.expectedPages, `${c.id} CLI expected ${c.expectedPages}p, got ${cliMeta.pages}p`);
          assert.equal(wasmRes.pageCount, c.expectedPages, `${c.id} Wasm expected ${c.expectedPages}p, got ${wasmRes.pageCount}p`);
          hashes.push(`${c.id}=${sha256(cliPdf).slice(0, 8)}`);

          if (pdftotextAvailable) {
            const ptt = spawnSync('pdftotext', ['-enc', 'UTF-8', cliOut, '-'], { encoding: 'utf8', timeout: 15_000 });
            assert.equal(ptt.status, 0, `${c.id} pdftotext failed: ${ptt.stderr}`);
            const pages = ptt.stdout.split('\f').slice(0, -1);
            assert.equal(pages.length, c.expectedPages, `${c.id} extracted ${pages.length} pages, expected ${c.expectedPages}`);
            const joined = pages.join('\n');

            if (c.id === 'gh12-repro-a') {
              let prev = -1;
              for (let i = 1; i <= 30; i++) {
                const pos = joined.indexOf(`P${i}:`, prev + 1);
                assert.ok(pos > prev, `gh12-repro-a missing/out-of-order P${i}:`);
                prev = pos;
              }
            } else if (c.id === 'gh12-repro-b') {
              for (let i = 1; i <= 30; i++) assert.ok(joined.includes(`C1-${i}:`), `gh12-repro-b missing C1-${i}:`);
              assert.ok(pages[0].includes('C2-1:') && pages[0].includes('C2-2:'), 'gh12-repro-b p1 missing C2-1..2');
              assert.ok(!pages[1].includes('C2-1:') && !pages[2].includes('C2-1:'), 'gh12-repro-b duplicated C2 on later pages');
            } else if (c.id === 'gh12-repro-c') {
              for (let i = 1; i <= 30; i++) assert.ok(joined.includes(`CC-${i}:`), `gh12-repro-c missing CC-${i}:`);
              for (let p = 0; p < 3; p++) {
                assert.ok(pages[p].includes('Header Col 1') && pages[p].includes('Header Col 2'), `gh12-repro-c p${p + 1} missing <thead>`);
              }
              assert.ok(pages[0].includes('CR-1:') && pages[0].includes('CR-4:'), 'gh12-repro-c p1 missing CR-1..4');
              assert.ok(!pages[1].includes('CR-1:') && !pages[2].includes('CR-1:'), 'gh12-repro-c duplicated CR on continuation pages');
              assert.ok(pages[2].includes('Row 2 Col 1') && pages[2].includes('Row 2 Col 2'), 'gh12-repro-c p3 missing Row 2');
            }
          }
        }
      } finally {
        eng.dispose();
      }
      console.log(`        (3/3 cases 3p CLI===Wasm: ${hashes.join(', ')})`);
    });

    await test('Regression [GH #15]: Block-in-inline splitting (<ol> in <strong>, <div> in <span>, nested inline, <a href>) & CLI === Wasm SHA-256', async () => {
      const gh15Html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 10mm; }
  body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 12pt; line-height: 1.4; color: #111; }
</style></head><body>
  <div><ol><li>First item</li><li>Second item</li></ol></div>
  <div><strong>Intro text: <br /><ol><li>First item</li><li>Second item</li></ol></strong></div>
  <div><span style="color:#b00">before <div>block one</div><div>block two</div> after</span></div>
  <div><span style="color:#06c"><em>outer <ol><li>Item A</li><li>Item B</li></ol> tail</em></span></div>
  <div><a href="https://example.com/gh15">link before <div style="padding:4px;border:1px solid #999">clickable block</div> link after</a></div>
</body></html>`;

      const fonts = bundledFonts.filter((f) => f.family === 'IBM Plex Sans');
      const inPath = join(workDir, 'gh15.html');
      const cliOut = join(workDir, 'gh15-cli.pdf');
      writeFileSync(inPath, gh15Html, 'utf8');

      const cliFontArgs = fonts.flatMap((f) => ['--font', `${f.family}=${f.path}`]);
      const cliRes = runCli([inPath, ...cliFontArgs, '-o', cliOut, '--json'], { encoding: 'utf8' });
      assert.equal(cliRes.status, 0, `GH #15 CLI failed: ${cliRes.stderr}`);
      const cliMeta = JSON.parse(cliRes.stdout.trim());
      const cliPdf = new Uint8Array(readFileSync(cliOut));

      const eng = await createEngine(distWasmPath);
      let wasmRes;
      try {
        for (const f of fonts) eng.registerFont({ family: f.family, weight: f.weight, style: f.style, data: f.data });
        wasmRes = eng.renderDetailed(gh15Html);
      } finally {
        eng.dispose();
      }

      const { text } = assertValidPdf(cliPdf, 'GH #15 CLI');
      assertValidPdf(wasmRes.pdf, 'GH #15 Wasm');
      assert.equal(sha256(cliPdf), sha256(wasmRes.pdf), 'GH #15 CLI !== Wasm SHA-256');
      assert.equal(cliMeta.pages, 1);
      assert.equal(wasmRes.pageCount, 1);
      const uriMatches = text.match(/\/URI\s*\(https:\/\/example\.com\/gh15\)/g) || [];
      assert.ok(uriMatches.length >= 3, `GH #15 expected >= 3 /URI link annotations, got ${uriMatches.length}`);

      if (pdftotextAvailable) {
        const ptt = spawnSync('pdftotext', ['-layout', cliOut, '-'], { encoding: 'utf8', timeout: 15_000 });
        assert.equal(ptt.status, 0, `GH #15 pdftotext failed: ${ptt.stderr}`);
        const lines = ptt.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0);

        assert.equal(lines.filter((l) => /1\.\s+First item/.test(l)).length, 2, `GH #15 missing 1. First item:\n${ptt.stdout}`);
        assert.equal(lines.filter((l) => /2\.\s+Second item/.test(l)).length, 2, `GH #15 missing 2. Second item:\n${ptt.stdout}`);
        const ordered = [
          /1\.\s+First item/,
          /2\.\s+Second item/,
          /^Intro text:$/,
          /1\.\s+First item/,
          /2\.\s+Second item/,
          /^before$/,
          /^block one$/,
          /^block two$/,
          /^after$/,
          /^outer$/,
          /1\.\s+Item A/,
          /2\.\s+Item B/,
          /^tail$/,
          /^link before$/,
          /^clickable block$/,
          /^link after$/,
        ];
        let cursor = -1;
        for (const pat of ordered) {
          const idx = lines.findIndex((l, i) => i > cursor && pat.test(l));
          assert.ok(idx > cursor, `GH #15 expected separate line ${pat} after ${cursor}:\n${lines.join('\n')}`);
          cursor = idx;
        }
      }
      console.log(`        (1p, CLI===Wasm sha256=${sha256(cliPdf).slice(0, 12)})`);
    });

    // ========================================================================
    // PART 3: Security & Repository Hygiene Checks
    // ========================================================================
    await test('Security: caps: [] declared in core/package.blood & wasm/package.blood', async () => {
      for (const rel of ['core/package.blood', 'wasm/package.blood']) {
        const txt = readFileSync(join(repoRoot, rel), 'utf8');
        assert.ok(/caps\s*:\s*\[\s*\]/.test(txt), `${rel} must declare caps: []`);
      }
    });

    await test('Security: zero unsafe blocks or std.Unsafe references in core/ and wasm/', async () => {
      const scanDir = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            scanDir(full);
          } else if (entry.name.endsWith('.blood')) {
            const lines = readFileSync(full, 'utf8').split(/\r?\n/);
            lines.forEach((line, idx) => {
              const code = line.replace(/\/\/.*$/, '');
              assert.ok(
                !/\b(unsafe|std\.Unsafe)\b/.test(code),
                `Forbidden unsafe usage in ${full}:${idx + 1}: ${line.trim()}`
              );
            });
          }
        }
      };
      scanDir(join(repoRoot, 'core'));
      scanDir(join(repoRoot, 'wasm'));
    });

    await test('Hygiene: workspace.blood pins toolchain "0.0.25"', async () => {
      const ws = readFileSync(join(repoRoot, 'workspace.blood'), 'utf8');
      assert.ok(/toolchain\s*:\s*"0\.0\.25"/.test(ws), 'workspace.blood must pin toolchain: "0.0.25"');
    });

    await test('Security: dist/bloodpdf.wasm (and sdk/js/bloodpdf.wasm) have 0 Wasm host imports & < 2,000,000 B raw size', async () => {
      const MAX_WASM_RAW_BYTES = 2_000_000;
      const paths = [distWasmPath];
      if (existsSync(sdkWasmPath)) paths.push(sdkWasmPath);
      for (const p of paths) {
        const rawBytes = statSync(p).size;
        assert.ok(
          rawBytes < MAX_WASM_RAW_BYTES,
          `${p} raw size ${rawBytes} B exceeds strict < 2,000,000 B (< 2 MB) budget`
        );
        const mod = new WebAssembly.Module(readFileSync(p));
        const imports = WebAssembly.Module.imports(mod);
        assert.equal(imports.length, 0, `${p} must have 0 Wasm host imports, found ${imports.length}`);
      }
    });

    await test('Hygiene: zero .wasm or .pdf files tracked in git', async () => {
      if (!existsSync(join(repoRoot, '.git'))) {
        console.log('        (skipped: not inside a git repository)');
        return;
      }
      const r = spawnSync('git', ['ls-files', '*.wasm', '*.pdf'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.equal(r.status, 0, `git ls-files failed: ${r.stderr}`);
      assert.equal(
        r.stdout.trim(),
        '',
        `Found tracked .wasm/.pdf binaries in git:\n${r.stdout}`
      );
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  console.log(`\nbloodpdf E2E tests PASSED (${passed}/${passed})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
