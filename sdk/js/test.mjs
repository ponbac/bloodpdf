#!/usr/bin/env node
/**
 * Comprehensive Integration & Security Test Suite for the bloodpdf JS/TS ESM SDK (`sdk/js/index.mjs`).
 *
 * Zero external dependencies — uses only Node.js built-ins.
 *
 * Covers:
 *  - Unit helpers (`parseLengthPt`, `parseMargin`, `resolvePageSize`)
 *  - Wasm loading modes (auto-load, Uint8Array, ArrayBuffer, WebAssembly.Module, URL, Response, file path, error paths)
 *  - Zero-import security gate (real module + rejection of synthetic Wasm with imports)
 *  - Engine handle lifecycle (`registerFont`, `clearFonts`, `reset`, 50-render reuse loop, scoped `options.fonts`, `dispose`)
 *  - Render options (`pageSize` A4/Letter/Legal/A3/A5/custom, `landscape`, `margin` 1/2/4-value & object, `css` overrides)
 *  - Deep PDF 1.7 structural validation (`%PDF-1.7`, exact byte-offset `xref` table, `/Outlines`, `/Annots` URI & `#anchor`,
 *    Type0 + `/ToUnicode` for Turkish UTF-8 `ğüşiöçĞÜŞİÖÇ`/`₺`/`€`, inline `<svg>` vector commands,
 *    inline RGBA PNG `/Image` + `/SMask`, repeating `<thead>` across multi-page tables)
 *  - Adversarial & robustness tests (empty HTML, malformed/deeply-nested HTML, cyclic `var()`, SSRF/LFI tags,
 *    corrupt TTF rejection without poisoning subsequent renders)
 *  - Strict byte-for-byte SHA-256 determinism across repeated renders and independent engine instances
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

import {
  BloodPdfError,
  PAGE_SIZES,
  createEngine,
  parseLengthPt,
  parseMargin,
  renderPdf,
  renderPdfDetailed,
  resolvePageSize,
} from './index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const distWasmPath = resolve(repoRoot, 'dist', 'bloodpdf.wasm');
const fontsDir = resolve(repoRoot, 'web', 'fonts');

const latin1 = new TextDecoder('latin1');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Full structural PDF 1.7 validation including exact byte-offset verification
 * of every single `xref` entry against `N 0 obj` in the raw PDF byte buffer.
 */
function assertValidPdf(pdf, label = 'PDF') {
  assert.ok(pdf instanceof Uint8Array, `${label}: expected Uint8Array`);
  assert.ok(pdf.byteLength > 200, `${label}: PDF too small (${pdf.byteLength} bytes)`);

  const head = latin1.decode(pdf.subarray(0, 8));
  assert.equal(head, '%PDF-1.7', `${label}: expected %PDF-1.7 header, got ${JSON.stringify(head)}`);

  const text = latin1.decode(pdf);
  assert.ok(text.trimEnd().endsWith('%%EOF'), `${label}: missing %%EOF trailer`);

  const startxrefMatch = /startxref\r?\n(\d+)\r?\n%%EOF\s*$/.exec(text);
  assert.ok(startxrefMatch, `${label}: missing startxref offset before %%EOF`);
  const xrefOffset = Number(startxrefMatch[1]);
  assert.ok(
    xrefOffset > 0 && xrefOffset < pdf.byteLength,
    `${label}: startxref offset ${xrefOffset} out of bounds (${pdf.byteLength})`
  );

  const xrefSlice = latin1.decode(pdf.subarray(xrefOffset));
  assert.ok(xrefSlice.startsWith('xref\n') || xrefSlice.startsWith('xref\r\n'), `${label}: byte offset ${xrefOffset} does not begin with 'xref'`);

  const trailerIdx = xrefSlice.indexOf('trailer');
  assert.ok(trailerIdx > 0, `${label}: missing trailer after xref`);

  const xrefBody = xrefSlice.slice(0, trailerIdx).trim().split(/\r?\n/);
  assert.equal(xrefBody[0].trim(), 'xref', `${label}: malformed xref header`);

  let lineIdx = 1;
  const objOffsets = new Map();
  let totalEntries = 0;

  while (lineIdx < xrefBody.length) {
    const subHeader = /^(\d+)\s+(\d+)$/.exec(xrefBody[lineIdx].trim());
    assert.ok(subHeader, `${label}: invalid xref subsection header: ${JSON.stringify(xrefBody[lineIdx])}`);
    const firstObj = Number(subHeader[1]);
    const count = Number(subHeader[2]);
    lineIdx++;

    for (let k = 0; k < count; k++) {
      assert.ok(lineIdx < xrefBody.length, `${label}: truncated xref subsection`);
      const entryLine = xrefBody[lineIdx];
      lineIdx++;
      const m = /^(\d{10}) (\d{5}) ([fn])\s*$/.exec(entryLine);
      assert.ok(m, `${label}: invalid xref entry format: ${JSON.stringify(entryLine)}`);
      const objNum = firstObj + k;
      const offset = Number(m[1]);
      const gen = Number(m[2]);
      const state = m[3];
      totalEntries++;

      if (objNum === 0) {
        assert.equal(state, 'f', `${label}: object 0 must be free`);
        assert.equal(gen, 65535, `${label}: object 0 generation must be 65535`);
      } else if (state === 'n') {
        assert.ok(
          offset > 0 && offset < xrefOffset,
          `${label}: object ${objNum} offset ${offset} out of bounds`
        );
        const prefix = latin1.decode(pdf.subarray(offset, Math.min(offset + 32, pdf.byteLength)));
        const expected = `${objNum} 0 obj`;
        assert.ok(
          prefix.startsWith(expected) && /[\r\n\s]/.test(prefix[expected.length] || ''),
          `${label}: xref offset ${offset} for obj ${objNum} points to ${JSON.stringify(prefix.slice(0, 20))} instead of "${expected}"`
        );
        objOffsets.set(objNum, offset);
      }
    }
  }

  assert.ok(objOffsets.size >= 3, `${label}: expected at least 3 in-use PDF objects, got ${objOffsets.size}`);

  const trailerText = xrefSlice.slice(trailerIdx);
  const sizeMatch = /\/Size\s+(\d+)/.exec(trailerText);
  assert.ok(sizeMatch, `${label}: trailer missing /Size`);
  assert.equal(Number(sizeMatch[1]), totalEntries, `${label}: trailer /Size mismatch`);

  const rootMatch = /\/Root\s+(\d+)\s+0\s+R/.exec(trailerText);
  assert.ok(rootMatch, `${label}: trailer missing /Root`);
  const rootId = Number(rootMatch[1]);
  assert.ok(objOffsets.has(rootId), `${label}: /Root ${rootId} not in xref`);
  const rootOff = objOffsets.get(rootId);
  const rootObjSnippet = latin1.decode(pdf.subarray(rootOff, Math.min(rootOff + 256, pdf.byteLength)));
  assert.ok(rootObjSnippet.includes('/Type /Catalog'), `${label}: /Root object does not contain /Type /Catalog`);

  return { text, objOffsets, xrefOffset };
}

/**
 * Extract all `/MediaBox [x0 y0 x1 y1]` arrays from a PDF buffer.
 */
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

/**
 * Extract all indirect objects `{ id, dict, streamBytes, inflatedText }` from a PDF.
 */
function parsePdfObjects(pdf) {
  const { objOffsets } = assertValidPdf(pdf, 'parsePdfObjects');
  const sorted = [...objOffsets.entries()].sort((a, b) => a[1] - b[1]);
  const objects = new Map();

  for (let i = 0; i < sorted.length; i++) {
    const [id, start] = sorted[i];
    const end = i + 1 < sorted.length ? sorted[i + 1][1] : pdf.byteLength;
    const raw = pdf.subarray(start, end);
    const rawStr = latin1.decode(raw);
    const endobjIdx = rawStr.indexOf('endobj');
    const bodyStr = endobjIdx >= 0 ? rawStr.slice(0, endobjIdx) : rawStr;

    const streamMarkerIdx = bodyStr.indexOf('\nstream\n');
    let dict = bodyStr;
    let streamBytes = null;
    let inflatedText = null;

    if (streamMarkerIdx >= 0) {
      dict = bodyStr.slice(0, streamMarkerIdx);
      const dataStart = streamMarkerIdx + '\nstream\n'.length;
      const endStreamIdx = bodyStr.lastIndexOf('\nendstream');
      if (endStreamIdx > dataStart) {
        streamBytes = raw.subarray(dataStart, endStreamIdx);
        if (dict.includes('/FlateDecode')) {
          try {
            const inflated = inflateSync(streamBytes);
            inflatedText = latin1.decode(inflated);
          } catch {
            // Non-text or binary FlateDecode stream that failed inflate
          }
        } else {
          inflatedText = latin1.decode(streamBytes);
        }
      }
    }

    objects.set(id, { id, dict, streamBytes, inflatedText });
  }
  return objects;
}

/**
 * Return the ordered list of page content streams (decompressed) in a PDF.
 */
function extractPageContentStreams(pdf) {
  const objects = parsePdfObjects(pdf);
  const pageStreams = [];
  for (const obj of objects.values()) {
    if (obj.dict.includes('/Type /Page') && !obj.dict.includes('/Type /Pages')) {
      const m = /\/Contents\s+(\d+)\s+0\s+R/.exec(obj.dict);
      if (m) {
        const contentObj = objects.get(Number(m[1]));
        if (contentObj && contentObj.inflatedText !== null) {
          pageStreams.push(contentObj.inflatedText);
        }
      }
    }
  }
  return pageStreams;
}

/**
 * Standard IEEE 802.3 CRC-32 for building valid synthetic PNG test images.
 */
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
  const crc = crc32(out.subarray(4, 8 + len));
  view.setUint32(8 + len, crc, false);
  return out;
}

/**
 * Build a valid RGBA PNG (color type 6, 8-bit) with semi-transparent pixels
 * to exercise PNG decoding and PDF `/SMask` alpha XObject emission.
 */
function buildSyntheticRgbaPng(width, height) {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const rowStride = 1 + width * 4;
  const raw = new Uint8Array(rowStride * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowStride] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const off = y * rowStride + 1 + x * 4;
      raw[off] = 200; // R
      raw[off + 1] = 16; // G
      raw[off + 2] = 46; // B
      raw[off + 3] = (x + y) % 2 === 0 ? 255 : 128; // varying alpha -> triggers /SMask
    }
  }
  const idatData = deflateSync(raw);

  const chunks = [
    sig,
    makePngChunk('IHDR', ihdrData),
    makePngChunk('IDAT', idatData),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const png = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    png.set(c, pos);
    pos += c.length;
  }
  return png;
}

function loadBundledFont(filename) {
  const p = join(fontsDir, filename);
  assert.ok(existsSync(p), `Missing bundled font: ${p}`);
  return new Uint8Array(readFileSync(p));
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  [${String(passed).padStart(2, '0')}] ${name}`);
}

async function main() {
  console.log('Running bloodpdf JS/TS SDK comprehensive test suite ...\n');

  // --------------------------------------------------------------------------
  // 1. Unit helpers
  // --------------------------------------------------------------------------
  await test('Unit helper: parseLengthPt supports pt, mm, cm, in, px, numbers & rejects invalid inputs', async () => {
    assert.ok(Math.abs(parseLengthPt('25.4mm') - 72.0) < 1e-6);
    assert.ok(Math.abs(parseLengthPt('2.54cm') - 72.0) < 1e-6);
    assert.equal(parseLengthPt('1in'), 72.0);
    assert.equal(parseLengthPt('96px'), 72.0);
    assert.equal(parseLengthPt('36pt'), 36.0);
    assert.equal(parseLengthPt(' 12.5 '), 12.5);
    assert.equal(parseLengthPt(42), 42);
    assert.equal(parseLengthPt(0), 0);

    assert.throws(() => parseLengthPt(Number.NaN), TypeError);
    assert.throws(() => parseLengthPt(Number.POSITIVE_INFINITY), TypeError);
    assert.throws(() => parseLengthPt('15em'), TypeError);
    assert.throws(() => parseLengthPt('not-a-length'), TypeError);
    assert.throws(() => parseLengthPt({}), TypeError);
  });

  await test('Unit helper: parseMargin supports omitted, number, 1/2/3/4-value strings & object forms', async () => {
    assert.deepEqual(parseMargin(undefined), { top: -1, right: -1, bottom: -1, left: -1 });
    assert.deepEqual(parseMargin(null), { top: -1, right: -1, bottom: -1, left: -1 });
    assert.deepEqual(parseMargin(''), { top: -1, right: -1, bottom: -1, left: -1 });
    assert.deepEqual(parseMargin(24), { top: 24, right: 24, bottom: 24, left: 24 });

    const m1 = parseMargin('15mm');
    const pt15 = (15 * 72) / 25.4;
    assert.ok(Math.abs(m1.top - pt15) < 1e-6);
    assert.equal(m1.top, m1.right);
    assert.equal(m1.top, m1.bottom);
    assert.equal(m1.top, m1.left);

    const m2 = parseMargin('20mm,15mm');
    assert.ok(Math.abs(m2.top - (20 * 72) / 25.4) < 1e-6);
    assert.ok(Math.abs(m2.right - pt15) < 1e-6);
    assert.equal(m2.top, m2.bottom);
    assert.equal(m2.right, m2.left);

    const m3 = parseMargin('10pt 20pt 30pt');
    assert.deepEqual(m3, { top: 10, right: 20, bottom: 30, left: 20 });

    const m4 = parseMargin('10mm,15mm,20mm,25mm');
    assert.ok(Math.abs(m4.top - (10 * 72) / 25.4) < 1e-6);
    assert.ok(Math.abs(m4.right - (15 * 72) / 25.4) < 1e-6);
    assert.ok(Math.abs(m4.bottom - (20 * 72) / 25.4) < 1e-6);
    assert.ok(Math.abs(m4.left - (25 * 72) / 25.4) < 1e-6);

    const mObj = parseMargin({ top: '10mm', left: 36 });
    assert.ok(Math.abs(mObj.top - (10 * 72) / 25.4) < 1e-6);
    assert.equal(mObj.right, -1);
    assert.equal(mObj.bottom, -1);
    assert.equal(mObj.left, 36);

    assert.throws(() => parseMargin('1pt 2pt 3pt 4pt 5pt'), TypeError);
    assert.throws(() => parseMargin(true), TypeError);
  });

  await test('Unit helper: resolvePageSize supports A4/Letter/Legal/A3/A5, custom objects & rejects unknown', async () => {
    assert.deepEqual(resolvePageSize(undefined), { width: 0, height: 0 });
    assert.deepEqual(resolvePageSize('A4'), PAGE_SIZES.A4);
    assert.deepEqual(resolvePageSize('a4'), PAGE_SIZES.A4);
    assert.deepEqual(resolvePageSize('Letter'), PAGE_SIZES.Letter);
    assert.deepEqual(resolvePageSize('Legal'), PAGE_SIZES.Legal);
    assert.deepEqual(resolvePageSize('A3'), PAGE_SIZES.A3);
    assert.deepEqual(resolvePageSize('A5'), PAGE_SIZES.A5);

    const custom = resolvePageSize({ width: '100mm', height: '150mm' });
    assert.ok(Math.abs(custom.width - (100 * 72) / 25.4) < 1e-6);
    assert.ok(Math.abs(custom.height - (150 * 72) / 25.4) < 1e-6);

    assert.throws(() => resolvePageSize('Tabloid'), TypeError);
    assert.throws(() => resolvePageSize({ width: 100 }), TypeError);
  });

  // --------------------------------------------------------------------------
  // 2. Wasm loading modes & zero-import security gate
  // --------------------------------------------------------------------------
  const rawWasmBytes = readFileSync(distWasmPath);

  await test('Wasm load mode: default auto-load & zero-import security invariants', async () => {
    const engine = await createEngine();
    try {
      assert.deepEqual(engine.imports, []);
      assert.equal(engine.imports.length, 0);
      assert.ok(engine.abiVersion >= 1, `expected abiVersion >= 1, got ${engine.abiVersion}`);
      assert.ok(engine.wasmBytesLength > 100_000, `unexpected wasm size: ${engine.wasmBytesLength}`);
    } finally {
      engine.dispose();
    }
  });

  await test('Wasm load modes: Uint8Array, ArrayBuffer, WebAssembly.Module, file URL, Response & string path', async () => {
    // Uint8Array
    const e1 = await createEngine(new Uint8Array(rawWasmBytes));
    assert.equal(e1.imports.length, 0);
    assert.equal(e1.wasmBytesLength, rawWasmBytes.byteLength);
    e1.dispose();

    // ArrayBuffer
    const ab = rawWasmBytes.buffer.slice(rawWasmBytes.byteOffset, rawWasmBytes.byteOffset + rawWasmBytes.byteLength);
    const e2 = await createEngine(ab);
    assert.equal(e2.imports.length, 0);
    assert.equal(e2.wasmBytesLength, rawWasmBytes.byteLength);
    e2.dispose();

    // Precompiled WebAssembly.Module (Cloudflare Workers pattern)
    const mod = await WebAssembly.compile(rawWasmBytes);
    assert.equal(WebAssembly.Module.imports(mod).length, 0);
    const e3 = await createEngine(mod);
    assert.equal(e3.imports.length, 0);
    assert.equal(e3.wasmBytesLength, null);
    e3.dispose();

    // file:// URL
    const e4 = await createEngine(pathToFileURL(distWasmPath));
    assert.equal(e4.imports.length, 0);
    e4.dispose();

    // Response (Browser/Edge streaming pattern)
    const resp = new Response(rawWasmBytes, {
      status: 200,
      headers: { 'content-type': 'application/wasm' },
    });
    const e5 = await createEngine(resp);
    assert.equal(e5.imports.length, 0);
    e5.dispose();

    // Local filesystem string path
    const e6 = await createEngine(distWasmPath);
    assert.equal(e6.imports.length, 0);
    e6.dispose();
  });

  await test('Wasm load error handling: bad Response, corrupt Wasm, unsupported type & non-zero-import rejection', async () => {
    // HTTP 404 Response
    const badResp = new Response('not found', { status: 404 });
    await assert.rejects(() => createEngine(badResp), BloodPdfError);

    // Corrupt Wasm bytes
    await assert.rejects(() => createEngine(new Uint8Array([0x00, 0x01, 0x02, 0x03])), WebAssembly.CompileError);

    // Unsupported source type
    await assert.rejects(() => createEngine(12345), TypeError);

    // Nonexistent path
    await assert.rejects(() => createEngine('/nonexistent/path/bloodpdf.wasm'));

    // Synthetic valid Wasm module declaring 1 host import `(import "env" "evil" (func))` -> MUST be rejected!
    const wasmWithImport = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
      0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type section: () -> ()
      0x02, 0x0c, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x04, 0x65, 0x76, 0x69, 0x6c, 0x00, 0x00, // import env.evil
    ]);
    const evilMod = await WebAssembly.compile(wasmWithImport);
    assert.equal(WebAssembly.Module.imports(evilMod).length, 1);
    await assert.rejects(
      () => createEngine(evilMod),
      (err) => err instanceof BloodPdfError && /0 host imports/i.test(err.message)
    );
  });

  // --------------------------------------------------------------------------
  // 3. Engine handle lifecycle
  // --------------------------------------------------------------------------
  const plexSansRegular = loadBundledFont('IBMPlexSans-Regular.ttf');
  const plexSansBold = loadBundledFont('IBMPlexSans-Bold.ttf');
  const plexSansItalic = loadBundledFont('IBMPlexSans-Italic.ttf');
  const plexMonoRegular = loadBundledFont('IBMPlexMono-Regular.ttf');

  await test('Engine lifecycle: registerFont (multiple families, weights 400/700, styles normal/italic) & validation', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      assert.equal(
        engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular }),
        1
      );
      assert.equal(
        engine.registerFont({ family: 'IBM Plex Sans', weight: 700, style: 'normal', data: plexSansBold }),
        2
      );
      assert.equal(
        engine.registerFont({ family: 'IBM Plex Sans', weight: 'normal', style: 'italic', data: plexSansItalic }),
        3
      );
      assert.equal(
        engine.registerFont({ family: 'IBM Plex Mono', weight: 400, style: 'normal', data: plexMonoRegular }),
        4
      );

      // Validation errors
      assert.throws(() => engine.registerFont({ family: '', data: plexSansRegular }), TypeError);
      assert.throws(() => engine.registerFont({ family: 'Empty', data: new Uint8Array(0) }), BloodPdfError);

      const html = `<!doctype html><html><head><style>
        body { font-family: "IBM Plex Sans", sans-serif; }
        code { font-family: "IBM Plex Mono", monospace; }
      </style></head><body>
        <p>Normal <strong>Bold</strong> <em>Italic</em> <code>Monospace</code></p>
      </body></html>`;
      const res = engine.renderDetailed(html);
      const { text } = assertValidPdf(res.pdf, 'multi-font');
      // All 4 distinct font variants should be embedded as Type0 fonts
      const type0Count = (text.match(/\/Subtype \/Type0/g) || []).length;
      assert.ok(type0Count >= 4, `expected >= 4 Type0 embedded fonts, found ${type0Count}`);
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: registerFont accepts boolean italic: true alias matching style: "italic" byte-for-byte', async () => {
    const html = `<!doctype html><html><head><style>
      body { font-family: "IBM Plex Sans", sans-serif; }
      em { font-style: italic; }
    </style></head><body>
      <p>Regular text and <em>italicized Turkish ğüşiöçĞÜŞİÖÇ</em>.</p>
    </body></html>`;

    const eStyle = await createEngine(rawWasmBytes);
    const eAlias = await createEngine(rawWasmBytes);
    const ePrecedence = await createEngine(rawWasmBytes);
    try {
      eStyle.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      eStyle.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'italic', data: plexSansItalic });

      eAlias.registerFont({ family: 'IBM Plex Sans', weight: 400, italic: false, data: plexSansRegular });
      eAlias.registerFont({ family: 'IBM Plex Sans', weight: 400, italic: true, data: plexSansItalic });

      const pdfStyle = eStyle.render(html);
      const pdfAlias = eAlias.render(html);
      assertValidPdf(pdfStyle, 'style: italic');
      assertValidPdf(pdfAlias, 'italic: true alias');
      assert.equal(sha256(pdfAlias), sha256(pdfStyle), 'italic: true alias must produce byte-identical PDF to style: "italic"');
      assert.ok(latin1.decode(pdfAlias).includes('IBMPlexSans-Italic'), 'italic: true must embed italic TTF');

      // Explicit `style: "normal"` takes precedence over `italic: true`
      ePrecedence.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', italic: true, data: plexSansRegular });
      const pdfPrec = ePrecedence.render('<p style="font-family:\'IBM Plex Sans\'">Normal</p>');
      assertValidPdf(pdfPrec, 'style precedence');
      assert.ok(!latin1.decode(pdfPrec).includes('IBMPlexSans-Italic'));
    } finally {
      eStyle.dispose();
      eAlias.dispose();
      ePrecedence.dispose();
    }
  });

  await test('Engine lifecycle: Wasm RuntimeError trap recovery re-instantiates cleanly and preserves registered fonts', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 700, style: 'normal', data: plexSansBold });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, italic: true, data: plexSansItalic });

      const validHtml = `<!doctype html><html><head><style>
        body { font-family: "IBM Plex Sans", sans-serif; }
      </style></head><body>
        <h1>İstanbul Recovery Proof</h1>
        <p>Normal <strong>Bold ğüşiöç</strong> <em>Italic ₺1.250,00</em></p>
      </body></html>`;

      const baselinePdf = engine.render(validHtml, { pageSize: 'A4', margin: '15mm' });
      assertValidPdf(baselinePdf, 'pre-trap baseline');
      const baselineHash = sha256(baselinePdf);
      const poisonedInstance = engine._instance;

      // Simulate a Wasm runtime trap (e.g. memory access out of bounds) inside bloodpdf_render
      const fakeExports = {
        ...engine._e,
        bloodpdf_render: () => {
          throw new WebAssembly.RuntimeError('memory access out of bounds');
        },
      };
      engine._e = fakeExports;

      let caught = null;
      try {
        engine.render(validHtml, { pageSize: 'A4', margin: '15mm' });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof BloodPdfError, `expected BloodPdfError, got ${caught}`);
      assert.ok(
        caught.cause instanceof WebAssembly.RuntimeError,
        `expected BloodPdfError.cause to be WebAssembly.RuntimeError, got ${caught.cause}`
      );
      assert.match(caught.message, /recovered cleanly/i);
      assert.notEqual(engine._instance, poisonedInstance, 'poisoned WebAssembly.Instance must be replaced');

      // The VERY NEXT render on the same engine instance must succeed cleanly with all cached fonts intact!
      const recoveredRes = engine.renderDetailed(validHtml, { pageSize: 'A4', margin: '15mm' });
      assertValidPdf(recoveredRes.pdf, 'post-trap recovered');
      assert.equal(recoveredRes.pageCount, 1);
      assert.equal(
        sha256(recoveredRes.pdf),
        baselineHash,
        'recovered engine must preserve all registered fonts and match baseline SHA-256 byte-for-byte'
      );
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: clearFonts() removes custom fonts & falls back to Standard 14', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const html = '<html><head><style>body{font-family:"IBM Plex Sans",sans-serif;}</style></head><body><p>Hello World</p></body></html>';

      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      const withFont = engine.render(html);
      assert.ok(latin1.decode(withFont).includes('/Subtype /Type0'), 'expected embedded Type0 font before clearFonts');

      engine.clearFonts();
      const withoutFont = engine.render(html);
      assertValidPdf(withoutFont, 'after clearFonts');
      assert.ok(
        !latin1.decode(withoutFont).includes('/Subtype /Type0'),
        'expected no Type0 font after clearFonts()'
      );
      assert.ok(
        latin1.decode(withoutFont).includes('/Subtype /Type1'),
        'expected Standard 14 Type1 fallback after clearFonts()'
      );
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: reset() clears fonts & state while keeping engine usable', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const html = '<html><head><style>body{font-family:"IBM Plex Sans",sans-serif;}</style></head><body><p>Reset check</p></body></html>';
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      const before = engine.render(html);
      assert.ok(latin1.decode(before).includes('/Subtype /Type0'));

      engine.reset();
      const afterReset = engine.render(html);
      assertValidPdf(afterReset, 'after reset');
      assert.ok(!latin1.decode(afterReset).includes('/Subtype /Type0'), 'reset() must clear registered fonts');

      // Re-registering after reset() must yield identical bytes to initial render
      assert.equal(
        engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular }),
        1
      );
      const reRendered = engine.render(html);
      assert.equal(sha256(reRendered), sha256(before), 're-registering after reset must produce identical PDF');
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: 50 consecutive renders reusing registered fonts without leaks or drift', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 700, style: 'normal', data: plexSansBold });

      const html = `<!doctype html><html><head><style>body { font-family: "IBM Plex Sans", sans-serif; }</style></head><body>
        <h1>Invoice Loop</h1>
        <p>İstanbul — ğüşiöçĞÜŞİÖÇ · ₺1.250,00 · €35,00</p>
      </body></html>`;

      const first = engine.renderDetailed(html, { pageSize: 'A4', margin: '15mm' });
      assertValidPdf(first.pdf, 'loop-0');
      const expectedHash = sha256(first.pdf);
      const memAfterFirst = engine._e.memory.buffer.byteLength;

      for (let i = 1; i < 50; i++) {
        const res = engine.renderDetailed(html, { pageSize: 'A4', margin: '15mm' });
        assert.equal(res.pageCount, 1);
        assert.equal(sha256(res.pdf), expectedHash, `render #${i} hash drifted`);
      }

      const memAfterFifty = engine._e.memory.buffer.byteLength;
      // Linear memory should not grow unboundedly across 50 identical renders
      assert.ok(
        memAfterFifty <= memAfterFirst + 8 * 1024 * 1024,
        `unexpected Wasm linear memory growth: ${memAfterFirst} -> ${memAfterFifty}`
      );
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: per-call options.fonts does not clobber persistently registered fonts', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'PersistFont', weight: 400, style: 'normal', data: plexSansRegular });
      const persistHtml = '<html><head><style>body{font-family:"PersistFont",sans-serif;}</style></head><body><p>Persist ğüşiöç</p></body></html>';
      const scopedHtml = '<html><head><style>body{font-family:"ScopedFont",monospace;}</style></head><body><p>Scoped ğüşiöç</p></body></html>';

      const before = engine.render(persistHtml);
      const scoped = engine.render(scopedHtml, {
        fonts: [{ family: 'ScopedFont', weight: 400, style: 'normal', data: plexMonoRegular }],
      });
      const after = engine.render(persistHtml);

      assertValidPdf(scoped, 'scoped fonts');
      assert.ok(latin1.decode(scoped).includes('/Subtype /Type0'));
      assert.equal(sha256(before), sha256(after), 'persistent font state must survive scoped options.fonts render');
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: dispose() is idempotent and blocks all subsequent operations', async () => {
    const engine = await createEngine(rawWasmBytes);
    engine.dispose();
    // Second dispose should be a safe no-op
    engine.dispose();

    assert.throws(() => engine.render('<p>hi</p>'), BloodPdfError);
    assert.throws(() => engine.renderDetailed('<p>hi</p>'), BloodPdfError);
    assert.throws(
      () => engine.registerFont({ family: 'X', data: plexSansRegular }),
      BloodPdfError
    );
    assert.throws(() => engine.clearFonts(), BloodPdfError);
    assert.throws(() => engine.reset(), BloodPdfError);
  });

  // --------------------------------------------------------------------------
  // 4. Render options (pageSize, landscape, margin, css)
  // --------------------------------------------------------------------------
  await test('Render option: pageSize A4, Letter, Legal & custom emit exact /MediaBox dimensions', async () => {
    const html = '<h1>Geometry</h1><p>MediaBox exact dimension verification.</p>';
    const cases = [
      { pageSize: 'A4', w: 595.28, h: 841.89 },
      { pageSize: 'Letter', w: 612.0, h: 792.0 },
      { pageSize: 'Legal', w: 612.0, h: 1008.0 },
      { pageSize: 'A3', w: 841.89, h: 1190.55 },
      { pageSize: 'A5', w: 419.53, h: 595.28 },
      { pageSize: { width: 400, height: 600 }, w: 400.0, h: 600.0 },
    ];

    const engine = await createEngine(rawWasmBytes);
    try {
      for (const c of cases) {
        const pdf = engine.render(html, { pageSize: c.pageSize, landscape: false });
        assertValidPdf(pdf, `pageSize=${JSON.stringify(c.pageSize)}`);
        const boxes = extractMediaBoxes(pdf);
        assert.equal(boxes.length, 1, `expected 1 MediaBox for ${JSON.stringify(c.pageSize)}`);
        const [x0, y0, x1, y1] = boxes[0];
        assert.equal(x0, 0);
        assert.equal(y0, 0);
        assert.ok(Math.abs(x1 - c.w) < 0.05, `width mismatch for ${JSON.stringify(c.pageSize)}: got ${x1}, expected ${c.w}`);
        assert.ok(Math.abs(y1 - c.h) < 0.05, `height mismatch for ${JSON.stringify(c.pageSize)}: got ${y1}, expected ${c.h}`);
      }
    } finally {
      engine.dispose();
    }
  });

  await test('Render option: landscape: true swaps /MediaBox width & height for A4, Letter, Legal', async () => {
    const html = '<h1>Landscape</h1><p>Swapped MediaBox test.</p>';
    const cases = [
      { pageSize: 'A4', w: 841.89, h: 595.28 },
      { pageSize: 'Letter', w: 792.0, h: 612.0 },
      { pageSize: 'Legal', w: 1008.0, h: 612.0 },
    ];
    const engine = await createEngine(rawWasmBytes);
    try {
      for (const c of cases) {
        const pdf = engine.render(html, { pageSize: c.pageSize, landscape: true });
        assertValidPdf(pdf, `${c.pageSize} landscape`);
        const boxes = extractMediaBoxes(pdf);
        assert.equal(boxes.length, 1);
        const [, , x1, y1] = boxes[0];
        assert.ok(Math.abs(x1 - c.w) < 0.05, `${c.pageSize} landscape width: got ${x1}, expected ${c.w}`);
        assert.ok(Math.abs(y1 - c.h) < 0.05, `${c.pageSize} landscape height: got ${y1}, expected ${c.h}`);
      }
    } finally {
      engine.dispose();
    }
  });

  await test('Render option: margin single, 2-value, 4-value string & equivalent object forms', async () => {
    const html = '<p>Margin positioning check with enough text to verify content placement.</p>';
    const engine = await createEngine(rawWasmBytes);
    try {
      const m1 = engine.render(html, { pageSize: 'A4', margin: '15mm' });
      const m2 = engine.render(html, { pageSize: 'A4', margin: '20mm,15mm' });
      const m4 = engine.render(html, { pageSize: 'A4', margin: '10mm,15mm,20mm,25mm' });
      const mObj = engine.render(html, {
        pageSize: 'A4',
        margin: { top: '10mm', right: '15mm', bottom: '20mm', left: '25mm' },
      });

      assertValidPdf(m1, 'margin 1-val');
      assertValidPdf(m2, 'margin 2-val');
      assertValidPdf(m4, 'margin 4-val');
      assertValidPdf(mObj, 'margin obj');

      // 4-value string and equivalent object MUST produce byte-for-byte identical PDFs
      assert.equal(sha256(m4), sha256(mObj), '4-value margin string must match equivalent object byte-for-byte');
      // Distinct margins must alter rendered layout bytes
      assert.notEqual(sha256(m1), sha256(m2), 'different margins should produce distinct layout streams');
      assert.notEqual(sha256(m1), sha256(m4), 'different margins should produce distinct layout streams');
    } finally {
      engine.dispose();
    }
  });

  await test('Render option: css extra stylesheet (string & array) overrides inline styles & pagination', async () => {
    const html = `
      <style>
        .sec { color: #000000; }
      </style>
      <div class="sec">Section One</div>
      <div class="sec second">Section Two</div>
    `;
    const engine = await createEngine(rawWasmBytes);
    try {
      const base = engine.renderDetailed(html, { pageSize: 'A4' });
      assert.equal(base.pageCount, 1);

      const withBreak = engine.renderDetailed(html, {
        pageSize: 'A4',
        css: '.second { break-before: page; }',
      });
      assertValidPdf(withBreak.pdf, 'css override break');
      assert.equal(withBreak.pageCount, 2, 'extra CSS break-before: page should produce 2 pages');

      const withCssArray = engine.renderDetailed(html, {
        pageSize: 'A4',
        css: ['.sec { color: #b91c1c; }', '.second { break-before: page; }'],
      });
      assertValidPdf(withCssArray.pdf, 'css array override');
      assert.equal(withCssArray.pageCount, 2);
      assert.notEqual(sha256(withBreak.pdf), sha256(withCssArray.pdf));
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 5. Deep PDF 1.7 feature assertions
  // --------------------------------------------------------------------------
  await test('PDF feature: /Outlines hierarchical bookmarks generated from <h1>–<h3> headings', async () => {
    const html = `
      <h1>Chapter One</h1>
      <p>Intro text.</p>
      <h2>Section 1.1</h2>
      <p>Detail text.</p>
      <h3>Subsection 1.1.1</h3>
      <p>Deep text.</p>
      <div style="break-before: page;"></div>
      <h1>Chapter Two — İstanbul</h1>
      <p>Page two body.</p>
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4' });
    const { text } = assertValidPdf(res.pdf, 'outlines');
    assert.equal(res.pageCount, 2);
    assert.ok(text.includes('/Outlines '), 'Catalog must reference /Outlines');
    assert.ok(text.includes('/Type /Outlines'), 'PDF must contain /Type /Outlines dictionary');
    assert.ok(text.includes('/Title (Chapter One)'), 'Missing h1 outline title');
    assert.ok(text.includes('/Title (Section 1.1)'), 'Missing h2 outline title');
    assert.ok(text.includes('/Title (Subsection 1.1.1)'), 'Missing h3 outline title');
    // Turkish heading with non-ASCII 'İ' and '—' should be encoded as UTF-16BE <FEFF...>
    assert.ok(text.includes('/Title <FEFF'), 'Non-ASCII Turkish outline title must use UTF-16BE <FEFF...>');
  });

  await test('PDF feature: /Annots external /URI links and internal #anchor links', async () => {
    const html = `
      <p>Visit <a href="https://ilyasakin.dev/bloodpdf/">bloodpdf docs</a> or jump to <a href="#sec-target">Section 2</a>.</p>
      <div style="break-before: page;"></div>
      <h2 id="sec-target">Target Section on Page 2</h2>
      <p>Reached via internal anchor link.</p>
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4' });
    const { text } = assertValidPdf(res.pdf, 'annots');
    assert.equal(res.pageCount, 2);
    assert.ok(text.includes('/Annots ['), 'Page 1 must emit /Annots array');
    assert.ok(text.includes('/Subtype /Link'), 'Annotations must have /Subtype /Link');
    assert.ok(
      text.includes('/URI (https://ilyasakin.dev/bloodpdf/)'),
      'External link must emit /URI action'
    );
    assert.ok(
      /\/Dest\s*\[\s*\d+\s+0\s+R\s+\/XYZ/.test(text),
      'Internal #anchor link must emit /Dest [ <pageRef> /XYZ ... ]'
    );
  });

  await test('PDF feature: embedded Type0 + /ToUnicode CMap maps Turkish UTF-8 (ğüşiöçĞÜŞİÖÇ, ₺, €)', async () => {
    const html = `<!doctype html><html><head><style>body { font-family: "IBM Plex Sans", sans-serif; font-size: 12pt; }</style></head><body>
      <h1>İstanbul — Şirket Öğesi</h1>
      <p>ğüşiöç ĞÜŞİÖÇ — ₺12.450,00 / €340,50</p>
    </body></html>`;
    const res = await renderPdfDetailed(html, {
      pageSize: 'A4',
      fonts: [{ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular }],
    });
    const { text } = assertValidPdf(res.pdf, 'Turkish Type0');
    assert.ok(text.includes('/Subtype /Type0'), 'Missing /Type0 font');
    assert.ok(text.includes('/Subtype /CIDFontType2'), 'Missing /CIDFontType2 descendant');
    assert.ok(text.includes('/Encoding /Identity-H'), 'Missing /Identity-H encoding');
    assert.ok(text.includes('/ToUnicode '), 'Missing /ToUnicode reference');

    // Inflate the /ToUnicode CMap stream and verify actual Turkish & currency Unicode codepoints!
    const objects = parsePdfObjects(res.pdf);
    const cmapTexts = [];
    for (const obj of objects.values()) {
      if (obj.inflatedText && obj.inflatedText.includes('begincmap')) {
        cmapTexts.push(obj.inflatedText);
      }
    }
    assert.ok(cmapTexts.length >= 1, 'Expected at least 1 decompressed /ToUnicode CMap stream');
    const allCmap = cmapTexts.join('\n').toUpperCase();
    // Verify key Unicode mappings: ğ=011F, ş=015F, İ=0130, ₺=20BA, €=20AC
    for (const [label, hex] of [
      ['ğ (U+011F)', '011F'],
      ['ş (U+015F)', '015F'],
      ['İ (U+0130)', '0130'],
      ['₺ (U+20BA)', '20BA'],
      ['€ (U+20AC)', '20AC'],
    ]) {
      assert.ok(allCmap.includes(`<${hex}>`), `ToUnicode CMap missing mapping for ${label}`);
    }
  });

  await test('PDF feature: inline <svg> emits real vector drawing commands in content stream', async () => {
    const html = `
      <h1>Vector SVG</h1>
      <svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80">
        <rect x="4" y="4" width="112" height="72" rx="6" fill="#111827" stroke="#c8102e" stroke-width="2"/>
        <circle cx="40" cy="40" r="18" fill="#e5192e"/>
        <path d="M70 20 L105 40 L70 60 Z" fill="#10b981"/>
        <line x1="10" y1="70" x2="110" y2="70" stroke="#ffffff" stroke-width="1.5"/>
      </svg>
    `;
    const pdf = await renderPdf(html, { pageSize: 'A4' });
    assertValidPdf(pdf, 'inline svg');
    const streams = extractPageContentStreams(pdf);
    assert.equal(streams.length, 1);
    const s = streams[0];
    // Expect PDF vector path construction (m, l, c) & painting operators (f/S)
    assert.ok(/\s+m\n/.test(s), 'SVG page stream should contain moveto (m) operators');
    assert.ok(/\s+l\n/.test(s), 'SVG page stream should contain lineto (l) operators');
    assert.ok(/\s+c\n/.test(s), 'SVG circle/rounded-rect should emit cubic bezier (c) operators');
    assert.ok(/\b(f|f\*|B|S)\b/.test(s), 'SVG page stream should contain fill/stroke operators');
  });

  await test('PDF feature: inline RGBA PNG data-URI emits /Image XObject with /SMask alpha mask', async () => {
    const pngBytes = buildSyntheticRgbaPng(4, 4);
    const dataUri = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;
    const html = `
      <h1>Alpha PNG Test</h1>
      <img src="${dataUri}" width="64" height="64" alt="RGBA square" />
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4' });
    const { text } = assertValidPdf(res.pdf, 'rgba png');
    assert.equal(res.warnings.length, 0, `unexpected PNG warnings: ${res.warnings.join('; ')}`);
    assert.ok(text.includes('/Subtype /Image'), 'PDF must contain /Subtype /Image XObject');
    assert.ok(text.includes('/Width 4 /Height 4'), 'PNG Image XObject must record exact 4x4 dimensions');
    assert.ok(text.includes('/ColorSpace /DeviceRGB'), 'RGB channels must use /DeviceRGB');
    const smaskMatch = /\/SMask\s+(\d+)\s+0\s+R/.exec(text);
    assert.ok(smaskMatch, 'RGBA PNG with transparency must emit /SMask <id> 0 R');

    const objects = parsePdfObjects(res.pdf);
    const smaskObj = objects.get(Number(smaskMatch[1]));
    assert.ok(smaskObj, 'SMask object must exist in xref');
    assert.ok(
      smaskObj.dict.includes('/Subtype /Image') && smaskObj.dict.includes('/ColorSpace /DeviceGray'),
      'SMask XObject must be a /DeviceGray /Image'
    );
  });

  await test('PDF feature: repeating <thead> appears in content stream of every continuation page', async () => {
    const rows = [];
    for (let i = 1; i <= 90; i++) {
      rows.push(`<tr><td>ROW-${String(i).padStart(3, '0')}</td><td>Ledger entry #${i}</td><td>${i * 10}</td></tr>`);
    }
    const html = `
      <style>
        body { font-family: Helvetica, sans-serif; font-size: 10pt; }
        table { width: 100%; border-collapse: collapse; }
        th, td { border: 1pt solid #94a3b8; padding: 6pt; }
      </style>
      <table>
        <thead><tr><th>HDR_COL_ALPHA</th><th>HDR_COL_BETA</th><th>HDR_COL_GAMMA</th></tr></thead>
        <tbody>${rows.join('\n')}</tbody>
      </table>
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4', margin: '15mm' });
    assertValidPdf(res.pdf, 'repeating thead');
    assert.ok(res.pageCount >= 3, `expected >= 3 pages, got ${res.pageCount}`);

    const streams = extractPageContentStreams(res.pdf);
    assert.equal(streams.length, res.pageCount);
    for (let p = 0; p < streams.length; p++) {
      assert.ok(
        streams[p].includes('HDR_COL_ALPHA') && streams[p].includes('HDR_COL_BETA'),
        `Page ${p + 1}/${streams.length} is missing repeated <thead> header text`
      );
    }
  });

  await test('PDF feature: @page margin boxes resolve counter(page) & counter(pages) on every page', async () => {
    const html = `<!doctype html><html><head><style>
      @page {
        size: A4 portrait;
        margin: 18mm;
        @bottom-right {
          content: "Page " counter(page) " of " counter(pages);
          font-family: Helvetica, sans-serif;
          font-size: 9pt;
        }
      }
      .brk { break-before: page; }
    </style></head><body>
      <h1>Page One</h1>
      <div class="brk"><h1>Page Two</h1></div>
      <div class="brk"><h1>Page Three</h1></div>
    </body></html>`;
    const res = await renderPdfDetailed(html);
    assertValidPdf(res.pdf, '@page counters');
    assert.equal(res.pageCount, 3);
    const streams = extractPageContentStreams(res.pdf);
    assert.equal(streams.length, 3);
    assert.ok(streams[0].includes('Page 1 of 3'), 'Page 1 missing "Page 1 of 3"');
    assert.ok(streams[1].includes('Page 2 of 3'), 'Page 2 missing "Page 2 of 3"');
    assert.ok(streams[2].includes('Page 3 of 3'), 'Page 3 missing "Page 3 of 3"');
  });

  await test('PDF feature: /Info metadata emits <title> & <meta name="author"> with UTF-16BE Turkish support', async () => {
    const html = `<!doctype html><html><head>
      <title>İstanbul Raporu — 2026</title>
      <meta name="author" content="İlyas Akın" />
    </head><body><p>Metadata check.</p></body></html>`;
    const pdf = await renderPdf(html, { pageSize: 'A4' });
    const { text } = assertValidPdf(pdf, 'metadata');
    assert.ok(text.includes('/Info '), 'Trailer must reference /Info dictionary');
    assert.ok(text.includes('/Title <FEFF'), 'Non-ASCII Turkish /Title must be UTF-16BE <FEFF...>');
    assert.ok(text.includes('/Author <FEFF'), 'Non-ASCII Turkish /Author must be UTF-16BE <FEFF...>');
    assert.ok(text.includes('/Creator (bloodpdf 1.0.0)'), 'Missing /Creator metadata');
  });

  // --------------------------------------------------------------------------
  // 6. Adversarial & robustness tests
  // --------------------------------------------------------------------------
  await test('Adversarial: empty HTML "" & whitespace-only HTML produce valid 1-page PDF 1.7', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const rEmpty = engine.renderDetailed('');
      assertValidPdf(rEmpty.pdf, 'empty HTML');
      assert.equal(rEmpty.pageCount, 1);

      const rSpace = engine.renderDetailed('   \n\t\r\n   ');
      assertValidPdf(rSpace.pdf, 'whitespace HTML');
      assert.equal(rSpace.pageCount, 1);
    } finally {
      engine.dispose();
    }
  });

  await test('Adversarial: malformed HTML (unclosed tags, stray closes, bad entities, nested divs) renders cleanly', async () => {
    const open = '<div>'.repeat(16);
    const close = '</div>'.repeat(16);
    const malformed = `
      <!doctype html>
      <p><b>Unclosed bold <i>and italic</p>
      <table><tr><td>Stray cell</td></tr></not-a-tag></div>
      <p data-x=unquoted disabled>Entities: &amp; &notreal; &#; &#xZZZZ; &#99999999;</p>
      ${open}<span>Nested payload</span>${close}
      <!-- unclosed comment at EOF
    `;
    const res = await renderPdfDetailed(malformed, { pageSize: 'A4' });
    assertValidPdf(res.pdf, 'malformed HTML');
    assert.ok(res.pageCount >= 1);
  });

  await test('Adversarial: deeply nested <div> payloads (depth = 32, 120, 500) render cleanly in Wasm without trapping', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      for (const depth of [32, 120, 500]) {
        const html = `<!doctype html><html><body>${'<div>'.repeat(depth)}<span>NESTED_DEPTH_${depth}_OK</span>${'</div>'.repeat(depth)}</body></html>`;
        const res = engine.renderDetailed(html, { pageSize: 'A4' });
        assertValidPdf(res.pdf, `nested depth=${depth}`);
        assert.ok(res.pageCount >= 1, `depth=${depth}: expected >= 1 page`);
        const streams = extractPageContentStreams(res.pdf);
        assert.ok(
          streams.some((s) => s.includes(`NESTED_DEPTH_${depth}_OK`)),
          `depth=${depth}: inner text payload must be preserved in PDF content stream`
        );
      }
    } finally {
      engine.dispose();
    }
  });

  await test('Adversarial: cyclic CSS custom properties var() terminate cleanly without infinite loop', async () => {
    const html = `
      <style>
        :root {
          --a: var(--b);
          --b: var(--c);
          --c: var(--a);
          --self: var(--self, #111111);
        }
        body { color: var(--a, #0f172a); background: var(--self); padding: var(--b, 12pt); }
      </style>
      <h1>Cyclic var() Survival</h1>
      <p>Engine must break cycles deterministically.</p>
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4' });
    assertValidPdf(res.pdf, 'cyclic var()');
    assert.equal(res.pageCount, 1);
    assert.ok(res.renderMs < 5000, `cyclic var() took unexpectedly long: ${res.renderMs}ms`);
  });

  await test('Adversarial: SSRF & LFI hostile tags render cleanly with zero host I/O', async () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <link rel="stylesheet" href="file:///etc/passwd" />
          <link rel="stylesheet" href="http://169.254.169.254/latest/meta-data/iam/security-credentials/" />
          <script src="http://127.0.0.1:2375/containers/json"></script>
        </head>
        <body>
          <h1>SSRF / LFI Isolation Test</h1>
          <img src="http://169.254.169.254/latest/meta-data/" width="100" height="50" />
          <img src="file:///etc/shadow" width="100" height="50" />
          <iframe src="http://10.0.0.1/internal-admin"></iframe>
          <p>Zero Wasm host imports makes SSRF mathematically impossible.</p>
        </body>
      </html>
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4' });
    assertValidPdf(res.pdf, 'SSRF hostile HTML');
    assert.equal(res.pageCount, 1);
  });

  await test('Adversarial: corrupt TTF bytes rejected cleanly with warning without poisoning subsequent renders', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const corruptBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
      engine.registerFont({ family: 'BrokenFont', weight: 400, style: 'normal', data: corruptBytes });

      const badRes = engine.renderDetailed(
        '<html><head><style>body{font-family:"BrokenFont",sans-serif;}</style></head><body><p>Fallback render</p></body></html>'
      );
      assertValidPdf(badRes.pdf, 'corrupt TTF fallback');
      assert.ok(
        badRes.warnings.some((w) => /BrokenFont/i.test(w)),
        `expected warning mentioning BrokenFont, got: ${JSON.stringify(badRes.warnings)}`
      );

      // Clear and register a valid font — engine must not be poisoned!
      engine.clearFonts();
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });

      const cleanRes = engine.renderDetailed(
        '<html><head><style>body{font-family:"IBM Plex Sans",sans-serif;}</style></head><body><p>Temiz Türkçe: ğüşiöçĞÜŞİÖÇ ₺ €</p></body></html>'
      );
      assertValidPdf(cleanRes.pdf, 'post-recovery clean render');
      assert.equal(cleanRes.warnings.length, 0, `expected 0 warnings after recovery, got: ${cleanRes.warnings}`);
      assert.ok(latin1.decode(cleanRes.pdf).includes('/Subtype /Type0'));
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 7. Strict byte-for-byte SHA-256 determinism & stress
  // --------------------------------------------------------------------------
  await test('Determinism: byte-for-byte SHA-256 identical across repeated renders & separate engine instances', async () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>Determinism Proof — İstanbul</title>
          <style>
            @page { size: A4; margin: 15mm; @bottom-right { content: "Page " counter(page) " of " counter(pages); } }
            body { font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; }
            h1 { color: #c8102e; }
            table { width: 100%; border-collapse: collapse; }
            th, td { border: 1pt solid #cbd5e1; padding: 5pt; }
          </style>
        </head>
        <body>
          <h1 id="top">Deterministic Render Proof</h1>
          <p>Turkish UTF-8: ğüşiöçĞÜŞİÖÇ · ₺95.500,00 · €2.650,00 — <a href="https://example.com">link</a></p>
          <svg xmlns="http://www.w3.org/2000/svg" width="80" height="24" viewBox="0 0 80 24">
            <rect x="0" y="0" width="80" height="24" rx="4" fill="#111827"/>
            <circle cx="14" cy="12" r="6" fill="#e5192e"/>
          </svg>
          <table>
            <thead><tr><th>Key</th><th>Value</th></tr></thead>
            <tbody><tr><td>Imports</td><td>0</td></tr><tr><td>Caps</td><td>[]</td></tr></tbody>
          </table>
        </body>
      </html>
    `;
    const opts = {
      css: 'p { line-height: 1.5; }',
      pageSize: 'A4',
      margin: '15mm',
    };

    const eA = await createEngine(rawWasmBytes);
    const eB = await createEngine(rawWasmBytes);
    try {
      eA.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      eB.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });

      const rA1 = eA.renderDetailed(html, opts);
      const rA2 = eA.renderDetailed(html, opts);
      const rB1 = eB.renderDetailed(html, opts);
      const rTop = await renderPdf(html, {
        ...opts,
        fonts: [{ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular }],
      });

      assertValidPdf(rA1.pdf, 'det-A1');
      const h = sha256(rA1.pdf);
      assert.equal(sha256(rA2.pdf), h, 'repeated render on same engine must match SHA-256');
      assert.equal(sha256(rB1.pdf), h, 'separate engine instance must match SHA-256');
      assert.equal(sha256(rTop), h, 'top-level renderPdf must match SHA-256');
    } finally {
      eA.dispose();
      eB.dispose();
    }
  });

  await test('Multi-page stress render (20+ pages) with valid xref and deterministic re-render', async () => {
    const rows = [];
    for (let i = 1; i <= 750; i++) {
      rows.push(
        `<tr><td>TX-${String(i).padStart(4, '0')}</td><td>Line item ${i}</td><td>${(i * 13.75).toFixed(2)}</td></tr>`
      );
    }
    const html = `
      <html><head><style>
        body { font-family: Helvetica, sans-serif; font-size: 9pt; }
        table { width: 100%; border-collapse: collapse; }
        th, td { border: 1px solid #cbd5e1; padding: 4px 6px; }
      </style></head><body>
        <h1>Stress Test Table</h1>
        <table>
          <thead><tr><th>ID</th><th>Description</th><th>Amount</th></tr></thead>
          <tbody>${rows.join('')}</tbody>
        </table>
      </body></html>
    `;

    const engine = await createEngine(rawWasmBytes);
    try {
      const res = engine.renderDetailed(html, { pageSize: 'A4', margin: '12mm' });
      assertValidPdf(res.pdf, 'Stress PDF');
      assert.ok(res.pageCount >= 15, `expected >= 15 pages, got ${res.pageCount}`);
      const res2 = engine.renderDetailed(html, { pageSize: 'A4', margin: '12mm' });
      assert.equal(sha256(res.pdf), sha256(res2.pdf));
      console.log(`        (${res.pageCount} pages, ${(res.bytes / 1024).toFixed(1)} KiB in ${res.renderMs.toFixed(1)} ms)`);
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 8. Stage 4: GH #4 PNG Fast-Path, ImageCache, BMP/GIF, imageDecoder & maxMemoryBytes
  // --------------------------------------------------------------------------
  await test('GH #4: PNG /Predictor 15 raw IDAT pass-through & Indexed PNG /ColorSpace [/Indexed ...]', async () => {
    // 1. Opaque RGB PNG (color type 2) -> emits /Predictor 15 raw IDAT pass-through
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdrRgb = new Uint8Array(13);
    const vr = new DataView(ihdrRgb.buffer);
    vr.setUint32(0, 4, false);
    vr.setUint32(4, 4, false);
    ihdrRgb[8] = 8;
    ihdrRgb[9] = 2; // RGB
    const rawRgb = new Uint8Array((1 + 4 * 3) * 4);
    for (let y = 0; y < 4; y++) {
      rawRgb[y * 13] = 0;
      for (let x = 0; x < 4; x++) {
        rawRgb[y * 13 + 1 + x * 3] = 200;
        rawRgb[y * 13 + 2 + x * 3] = 16;
        rawRgb[y * 13 + 3 + x * 3] = 46;
      }
    }
    const rgbPng = Buffer.concat([
      sig,
      makePngChunk('IHDR', ihdrRgb),
      makePngChunk('IDAT', deflateSync(rawRgb)),
      makePngChunk('IEND', new Uint8Array(0)),
    ]);

    // 2. Indexed PNG (color type 3) -> emits /ColorSpace [/Indexed /DeviceRGB ...] + /Predictor 15
    const ihdrIdx = new Uint8Array(13);
    const vi = new DataView(ihdrIdx.buffer);
    vi.setUint32(0, 4, false);
    vi.setUint32(4, 4, false);
    ihdrIdx[8] = 8;
    ihdrIdx[9] = 3; // Indexed
    const plte = new Uint8Array([200, 16, 46, 15, 23, 42]);
    const rawIdx = new Uint8Array((1 + 4) * 4);
    for (let y = 0; y < 4; y++) {
      rawIdx[y * 5] = 0;
      for (let x = 0; x < 4; x++) rawIdx[y * 5 + 1 + x] = (x + y) & 1;
    }
    const idxPng = Buffer.concat([
      sig,
      makePngChunk('IHDR', ihdrIdx),
      makePngChunk('PLTE', plte),
      makePngChunk('IDAT', deflateSync(rawIdx)),
      makePngChunk('IEND', new Uint8Array(0)),
    ]);

    const html = `
      <img src="data:image/png;base64,${rgbPng.toString('base64')}" width="32" height="32" />
      <img src="data:image/png;base64,${idxPng.toString('base64')}" width="32" height="32" />
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4' });
    const { text } = assertValidPdf(res.pdf, 'PNG Predictor 15 + Indexed');
    assert.equal(res.warnings.length, 0, `unexpected warnings: ${res.warnings.join('; ')}`);
    assert.ok(text.includes('/Predictor 15'), 'Opaque/Indexed PNG must use /Predictor 15 raw IDAT pass-through');
    assert.ok(text.includes('/Indexed /DeviceRGB'), 'Indexed PNG must emit /ColorSpace [/Indexed /DeviceRGB ...]');
  });

  await test('GH #4: Compact Pure-Blood BMP (32-bit RGBA) & GIF89a (transparent) decoders', async () => {
    // Minimal 2x2 32-bit top-down BMP with varying alpha
    const bmp = new Uint8Array(54 + 16);
    const bv = new DataView(bmp.buffer);
    bmp[0] = 0x42;
    bmp[1] = 0x4d;
    bv.setUint32(2, bmp.length, true);
    bv.setUint32(10, 54, true);
    bv.setUint32(14, 40, true);
    bv.setInt32(18, 2, true);
    bv.setInt32(22, -2, true);
    bv.setUint16(26, 1, true);
    bv.setUint16(28, 32, true);
    bv.setUint32(34, 16, true);
    bmp.set([46, 16, 200, 255, 42, 23, 15, 128, 42, 23, 15, 128, 46, 16, 200, 255], 54);

    // Minimal valid 2x2 GIF89a with transparent index 1
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x02, 0x00, 0x02, 0x00, // 2x2
      0x80, 0x00, 0x00, // GCT flag, 2 colors
      0xc8, 0x10, 0x2e, 0x00, 0x00, 0x00, // palette [crimson, transparent]
      0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x01, 0x00, // GCE: transparent index 1
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, // Image Descriptor
      0x02, // LZW min code size = 2
      0x02, 0x4c, 0x01, // compressed 4 pixels [0,1,1,0]
      0x00, // block terminator
      0x3b, // trailer
    ]);

    const html = `
      <img src="data:image/bmp;base64,${Buffer.from(bmp).toString('base64')}" width="24" height="24" />
      <img src="data:image/gif;base64,${Buffer.from(gif).toString('base64')}" width="24" height="24" />
    `;
    const res = await renderPdfDetailed(html, { pageSize: 'A4' });
    const { text } = assertValidPdf(res.pdf, 'BMP + GIF');
    assert.equal(res.warnings.length, 0, `unexpected BMP/GIF warnings: ${res.warnings.join('; ')}`);
    const imgCount = (text.match(/\/Subtype \/Image/g) || []).length;
    assert.ok(imgCount >= 4, `expected >= 4 Image XObjects (2 RGB + 2 SMask), got ${imgCount}`);
    assert.ok(text.includes('/SMask '), 'Expected /SMask alpha mask for 32-bit BMP & transparent GIF');
  });

  await test('GH #4: engine.registerImage(name, bytes), clearImages(), content-hash cache & custom imageDecoder', async () => {
    const pngBytes = buildSyntheticRgbaPng(16, 16);
    const engine = await createEngine(rawWasmBytes);
    try {
      assert.equal(engine.registerImage('brand-logo', pngBytes), 1);

      const htmlNamed = `<p>Invoice</p><img src="brand-logo" width="48" height="48" /><img src="bloodpdf://brand-logo" width="24" height="24" />`;
      const r1 = engine.renderDetailed(htmlNamed, { pageSize: 'A4' });
      const r2 = engine.renderDetailed(htmlNamed, { pageSize: 'A4' });
      const { text } = assertValidPdf(r1.pdf, 'registered named image');
      assert.ok(text.includes('/Subtype /Image') && text.includes('/SMask '), 'Registered RGBA PNG must emit Image + SMask');
      assert.equal(sha256(r1.pdf), sha256(r2.pdf), 'Cached registered image must be deterministic');

      // Custom imageDecoder hook for external AVIF / WebP data-URIs (zero Wasm bloat)
      const webpHtml = `<img src="data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=" width="20" height="20" />`;
      const decodedRes = engine.renderDetailed(webpHtml, {
        pageSize: 'A4',
        imageDecoder: (_bytes, mime) => {
          assert.equal(mime, 'image/webp');
          return {
            width: 2,
            height: 2,
            rgba: new Uint8Array([
              200, 16, 46, 255, 15, 23, 42, 180,
              15, 23, 42, 180, 200, 16, 46, 255,
            ]),
          };
        },
      });
      const { text: decTxt } = assertValidPdf(decodedRes.pdf, 'custom imageDecoder');
      assert.ok(decTxt.includes('/Subtype /Image') && decTxt.includes('/SMask '));

      // clearImages() removes registered named image
      engine.clearImages();
      const afterClear = engine.renderDetailed('<img src="brand-logo" width="48" height="48" />', { pageSize: 'A4' });
      assert.ok(!latin1.decode(afterClear.pdf).includes('/Subtype /Image'), 'clearImages() must drop registered images');
    } finally {
      engine.dispose();
    }
  });

  await test('Memory budget: optional maxMemoryBytes allows stress50 <= 10 MiB & rejects low limit cleanly with recovery', async () => {
    const { getPresetById } = await import(pathToFileURL(join(repoRoot, 'web', 'presets.js')).href);
    const stress50Html = getPresetById('stress50').html;

    // 1. 10 MiB budget cleanly succeeds on 51-page stress50 (with all 5 IBM Plex TTFs!)
    const engine10 = await createEngine(rawWasmBytes, { maxMemoryBytes: 10 * 1024 * 1024 });
    try {
      engine10.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      engine10.registerFont({ family: 'IBM Plex Sans', weight: 700, style: 'normal', data: plexSansBold });
      engine10.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'italic', data: plexSansItalic });
      engine10.registerFont({ family: 'IBM Plex Mono', weight: 400, style: 'normal', data: plexMonoRegular });
      const res = engine10.renderDetailed(stress50Html, { pageSize: 'A4' });
      assertValidPdf(res.pdf, 'stress50 under 10 MiB maxMemoryBytes');
      assert.ok(res.pageCount >= 50);
      assert.ok(engine10.memoryBytes <= 10 * 1024 * 1024);

      // 2. Per-render strict low budget (1 MiB) cleanly throws BloodPdfError & recovers cleanly!
      assert.throws(
        () => engine10.renderDetailed(stress50Html, { pageSize: 'A4', maxMemoryBytes: 1 * 1024 * 1024 }),
        (err) => err instanceof BloodPdfError && /memory budget exceeded/i.test(err.message)
      );

      // 3. Engine MUST remain completely usable after memory-budget recovery with fonts intact!
      const afterRec = engine10.renderDetailed('<h1 style="font-family:\'IBM Plex Sans\'">Recovered ğüşiöç</h1>', { pageSize: 'A4' });
      const { text } = assertValidPdf(afterRec.pdf, 'post-maxMemoryBytes recovery');
      assert.ok(text.includes('/Subtype /Type0'), 'Registered fonts must survive maxMemoryBytes recovery');
    } finally {
      engine10.dispose();
    }

    // 4. createEngine({ wasmSource, maxMemoryBytes }) options-object form & validation
    await assert.rejects(() => createEngine({ wasmSource: rawWasmBytes, maxMemoryBytes: -5 }), TypeError);
    const engineOpt = await createEngine({ wasmSource: rawWasmBytes, maxMemoryBytes: 10 * 1024 * 1024 });
    try {
      const ok = engineOpt.render('<p>Options object createEngine</p>');
      assertValidPdf(ok, 'createEngine(options)');
    } finally {
      engineOpt.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 9. GH #5 (Missing Glyph Warnings) & GH #6 (&shy; Soft Hyphen)
  // --------------------------------------------------------------------------
  await test('GH #5: missing glyph warnings deduped for unmapped codepoints & 0 warnings for ignorables/covered text', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });

      // 1. Repeated missing glyph ★ (U+2605) -> warning emitted ONCE (deduped)
      const missingRes = engine.renderDetailed(
        `<p style="font-family: 'IBM Plex Sans'">missing: ★ ★ ★</p>`,
        { pageSize: 'A4' }
      );
      assertValidPdf(missingRes.pdf, 'GH #5 missing glyph');
      const starWarnings = missingRes.warnings.filter((w) => w.includes('no glyph for U+2605'));
      assert.equal(
        starWarnings.length,
        1,
        `expected exactly 1 deduped "no glyph for U+2605" warning, got: ${JSON.stringify(missingRes.warnings)}`
      );

      // 2. Default-ignorable characters -> 0 warnings
      const ignorableRes = engine.renderDetailed(
        `<p style="font-family: 'IBM Plex Sans'">a\u00ADb\u200Bc\u200Cd\u200De\u2060f\uFEFFg</p>`,
        { pageSize: 'A4' }
      );
      assertValidPdf(ignorableRes.pdf, 'GH #5 default-ignorable chars');
      assert.equal(
        ignorableRes.warnings.length,
        0,
        `expected 0 warnings for default-ignorable characters, got: ${JSON.stringify(ignorableRes.warnings)}`
      );

      // 3. Normal Turkish/ASCII with registered IBM Plex Sans -> 0 warnings
      const normalRes = engine.renderDetailed(
        `<p style="font-family: 'IBM Plex Sans'">İstanbul — ğüşiöçĞÜŞİÖÇ · Hello World 123</p>`,
        { pageSize: 'A4' }
      );
      assertValidPdf(normalRes.pdf, 'GH #5 normal Turkish/ASCII');
      assert.equal(
        normalRes.warnings.length,
        0,
        `expected 0 warnings for covered Turkish/ASCII, got: ${JSON.stringify(normalRes.warnings)}`
      );
    } finally {
      engine.dispose();
    }
  });

  await test('GH #6: &shy; soft hyphen — unbroken strip, narrow 2-line break & multi-&shy; word', async () => {
    /**
     * Extract text lines grouped by baseline Y from Std14 content streams
     * (handles both single-run and coalesced multi-Tm BT..ET blocks).
     */
    const extractTextLines = (pdf) => {
      const streams = extractPageContentStreams(pdf);
      const lines = [];
      const parseLiterals = (chunk) => {
        let out = '';
        let i = 0;
        while (i < chunk.length) {
          if (chunk[i] === '(') {
            i++;
            let depth = 1;
            while (i < chunk.length && depth > 0) {
              if (chunk[i] === '\\' && i + 1 < chunk.length) {
                out += chunk[i + 1];
                i += 2;
              } else if (chunk[i] === '(') {
                depth++;
                out += '(';
                i++;
              } else if (chunk[i] === ')') {
                depth--;
                if (depth > 0) out += ')';
                i++;
              } else {
                out += chunk[i];
                i++;
              }
            }
          } else {
            i++;
          }
        }
        return out;
      };
      for (const s of streams) {
        const blocks = s.match(/BT[\s\S]*?ET/g) || [];
        for (const blk of blocks) {
          const posRe = /(?:[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+([-\d.]+)\s+Tm|([-\d.]+)\s+([-\d.]+)\s+Td)/g;
          const matches = [...blk.matchAll(posRe)];
          if (matches.length === 0) {
            const t = parseLiterals(blk);
            if (t.length > 0) lines.push(t);
          } else {
            let curY = null;
            let curLine = '';
            for (let mIdx = 0; mIdx < matches.length; mIdx++) {
              const m = matches[mIdx];
              let nextY;
              if (m[1] !== undefined) {
                nextY = Number(m[1]);
              } else {
                const dy = Number(m[3]);
                nextY = (curY ?? 0) + dy;
              }
              const start = m.index + m[0].length;
              const end = mIdx + 1 < matches.length ? matches[mIdx + 1].index : blk.length;
              const t = parseLiterals(blk.slice(start, end));
              if (t.length === 0) {
                curY = nextY;
                continue;
              }
              if (curY !== null && Math.abs(curY - nextY) > 1e-3) {
                if (curLine.length > 0) lines.push(curLine);
                curLine = t;
              } else {
                curLine += t;
              }
              curY = nextY;
            }
            if (curLine.length > 0) lines.push(curLine);
          }
        }
      }
      return lines;
    };

    const engine = await createEngine(rawWasmBytes);
    try {
      // 1. Unbroken <p>soft&shy;hyphen</p> -> "softhyphen" and NO "soft-hyphen"
      const unbrokenRes = engine.renderDetailed('<p>soft&shy;hyphen</p>', { pageSize: 'A4' });
      assertValidPdf(unbrokenRes.pdf, 'GH #6 unbroken &shy;');
      const unbrokenLines = extractTextLines(unbrokenRes.pdf);
      assert.ok(
        unbrokenLines.some((l) => l.includes('softhyphen')),
        `expected unbroken PDF text to contain "softhyphen", got: ${JSON.stringify(unbrokenLines)}`
      );
      assert.ok(
        !unbrokenLines.some((l) => l.includes('soft-hyphen') || l.includes('soft-')),
        `unbroken PDF text must NOT contain hyphenated "soft-hyphen", got: ${JSON.stringify(unbrokenLines)}`
      );

      // 2. Narrow box <div style="width: 48px">soft&shy;hyphen</div> -> 2 lines: "soft-" and "hyphen"
      const narrowRes = engine.renderDetailed(
        '<div style="width: 48px; font-size: 12pt;">soft&shy;hyphen</div>',
        { pageSize: 'A4' }
      );
      assertValidPdf(narrowRes.pdf, 'GH #6 narrow &shy;');
      const narrowLines = extractTextLines(narrowRes.pdf);
      assert.equal(
        narrowLines.length,
        2,
        `expected narrow box to break into 2 lines, got: ${JSON.stringify(narrowLines)}`
      );
      assert.equal(narrowLines[0], 'soft-', `expected line 1 === "soft-", got ${JSON.stringify(narrowLines[0])}`);
      assert.equal(narrowLines[1], 'hyphen', `expected line 2 === "hyphen", got ${JSON.stringify(narrowLines[1])}`);

      // 3. Multi-&shy; word in narrow box -> visible "-" appears ONLY at actual line break(s), never mid-line
      const multiRes = engine.renderDetailed(
        '<div style="width: 68px; font-size: 12pt;">su&shy;per&shy;ca&shy;li&shy;fra&shy;gi&shy;lis&shy;tic</div>',
        { pageSize: 'A4' }
      );
      assertValidPdf(multiRes.pdf, 'GH #6 multi-&shy;');
      const multiLines = extractTextLines(multiRes.pdf);
      assert.ok(
        multiLines.length >= 2,
        `expected multi-&shy; word to break into >= 2 lines, got: ${JSON.stringify(multiLines)}`
      );
      for (let i = 0; i < multiLines.length; i++) {
        const line = multiLines[i];
        const isLast = i === multiLines.length - 1;
        if (isLast) {
          assert.ok(!line.includes('-'), `final line must not contain "-", got: ${JSON.stringify(line)}`);
        } else {
          assert.ok(line.endsWith('-'), `broken line ${i + 1} must end with "-", got: ${JSON.stringify(line)}`);
          assert.ok(
            !line.slice(0, -1).includes('-'),
            `broken line ${i + 1} must not have mid-line "-", got: ${JSON.stringify(line)}`
          );
        }
      }
      // Joining all lines after stripping trailing break hyphens must reconstruct the full word cleanly
      const reconstructed = multiLines.map((l, idx) => (idx < multiLines.length - 1 ? l.slice(0, -1) : l)).join('');
      assert.equal(reconstructed, 'supercalifragilistic');
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 10. Goldmine Regression Tests (PngSuite CRC, Unicode UAX #9/#14, WPT CSS)
  // --------------------------------------------------------------------------
  await test('Goldmine: PNG chunk CRC-32 validation rejects corrupt IHDR/IDAT CRCs cleanly without crashing', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const goodPng = buildSyntheticRgbaPng(4, 4);
      // Corrupt last byte of IHDR CRC (offset 8 sig + 4 len + 4 "IHDR" + 13 data + 3 = 32)
      const badIhdrPng = new Uint8Array(goodPng);
      badIhdrPng[32] ^= 0xff;
      // Corrupt last byte of IDAT CRC (4 bytes before IEND chunk = total - 12 - 1)
      const badIdatPng = new Uint8Array(goodPng);
      badIdatPng[badIdatPng.length - 13] ^= 0xff;

      const goodB64 = Buffer.from(goodPng).toString('base64');
      const badIhdrB64 = Buffer.from(badIhdrPng).toString('base64');
      const badIdatB64 = Buffer.from(badIdatPng).toString('base64');

      const okRes = engine.renderDetailed(`<img src="data:image/png;base64,${goodB64}" width="16" height="16">`);
      assertValidPdf(okRes.pdf, 'Goldmine valid PNG');
      assert.equal(okRes.warnings.length, 0);
      assert.ok(latin1.decode(okRes.pdf).includes('/Subtype /Image'));

      for (const [label, b64] of [['corrupt IHDR CRC', badIhdrB64], ['corrupt IDAT CRC', badIdatB64]]) {
        const badRes = engine.renderDetailed(`<p>ok</p><img src="data:image/png;base64,${b64}" width="16" height="16">`);
        assertValidPdf(badRes.pdf, `Goldmine ${label}`);
        assert.ok(
          badRes.warnings.some((w) => /CRC|PNG|image/i.test(w)),
          `expected PNG warning for ${label}, got: ${JSON.stringify(badRes.warnings)}`
        );
        assert.ok(
          !latin1.decode(badRes.pdf).includes('/Subtype /Image'),
          `${label} must not embed corrupt PNG as /Image`
        );
      }
    } finally {
      engine.dispose();
    }
  });

  await test('Goldmine: HTML5 entities (&Tab;/&NewLine;), U+2060 WJ zero-tofu & UAX #14 line breaking (ZWSP, WJ, hyphens:none)', async () => {
    const extractTextLines = (pdf) => {
      const lines = [];
      const parseLiterals = (chunk) => {
        let t = '';
        let i = 0;
        while (i < chunk.length) {
          if (chunk[i] === '(') {
            i++;
            let depth = 1;
            while (i < chunk.length && depth > 0) {
              if (chunk[i] === '\\' && i + 1 < chunk.length) { t += chunk[i + 1]; i += 2; }
              else if (chunk[i] === '(') { depth++; t += '('; i++; }
              else if (chunk[i] === ')') { depth--; if (depth > 0) t += ')'; i++; }
              else { t += chunk[i++]; }
            }
          } else { i++; }
        }
        return t;
      };
      for (const s of extractPageContentStreams(pdf)) {
        for (const blk of s.match(/BT[\s\S]*?ET/g) || []) {
          const posRe = /(?:[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+([-\d.]+)\s+Tm|([-\d.]+)\s+([-\d.]+)\s+Td)/g;
          const matches = [...blk.matchAll(posRe)];
          if (matches.length === 0) {
            const t = parseLiterals(blk);
            if (t.length > 0) lines.push(t);
          } else {
            let curY = null;
            let curLine = '';
            for (let mIdx = 0; mIdx < matches.length; mIdx++) {
              const m = matches[mIdx];
              let nextY;
              if (m[1] !== undefined) {
                nextY = Number(m[1]);
              } else {
                const dy = Number(m[3]);
                nextY = (curY ?? 0) + dy;
              }
              const start = m.index + m[0].length;
              const end = mIdx + 1 < matches.length ? matches[mIdx + 1].index : blk.length;
              const t = parseLiterals(blk.slice(start, end));
              if (t.length === 0) {
                curY = nextY;
                continue;
              }
              if (curY !== null && Math.abs(curY - nextY) > 1e-3) {
                if (curLine.length > 0) lines.push(curLine);
                curLine = t;
              } else {
                curLine += t;
              }
              curY = nextY;
            }
            if (curLine.length > 0) lines.push(curLine);
          }
        }
      }
      return lines;
    };

    const engine = await createEngine(rawWasmBytes);
    try {
      // 1. &Tab; and &NewLine; decoded cleanly (never literal "&Tab;" / "&NewLine;")
      const entRes = engine.renderDetailed('<p>sit&Tab;amet.&NewLine;next</p>', { pageSize: 'A4' });
      assertValidPdf(entRes.pdf, 'Goldmine entities');
      const entText = extractTextLines(entRes.pdf).join(' ');
      assert.ok(!entText.includes('&Tab;') && !entText.includes('&NewLine;'), `raw entities leaked: ${entText}`);
      assert.ok(entText.includes('sit') && entText.includes('amet.') && entText.includes('next'));

      // 2. U+2060 WJ produces 0 warnings and inhibits break after hyphen
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      const wjRes = engine.renderDetailed(
        `<div style="font-family:'IBM Plex Sans';width:30pt">AAAA-&#x2060;BBBB</div>`,
        { pageSize: 'A4' }
      );
      assertValidPdf(wjRes.pdf, 'Goldmine WJ');
      assert.equal(wjRes.warnings.length, 0, `expected 0 warnings for U+2060 WJ, got: ${JSON.stringify(wjRes.warnings)}`);

      // 3. Std14 line breaking: ZWSP breaks, WJ after hyphen does NOT break, hyphens:none suppresses &shy; break
      engine.clearFonts();
      const zwspLines = extractTextLines(
        engine.render('<div style="width:40pt;font-size:12pt">super&#x200B;cali&#x200B;fragilistic</div>')
      );
      assert.ok(zwspLines.length >= 3, `expected ZWSP to break into >= 3 lines, got: ${JSON.stringify(zwspLines)}`);

      const wjNoBreakLines = extractTextLines(
        engine.render('<div style="width:30pt;font-size:12pt">AAAA-&#x2060;BBBB</div>')
      );
      assert.equal(wjNoBreakLines.length, 1, `expected WJ after hyphen to keep 1 line, got: ${JSON.stringify(wjNoBreakLines)}`);

      const hyphensNoneLines = extractTextLines(
        engine.render('<div style="width:48px;font-size:12pt;hyphens:none">soft&shy;hyphen</div>')
      );
      assert.equal(hyphensNoneLines.length, 1, `expected hyphens:none to stay 1 line, got: ${JSON.stringify(hyphensNoneLines)}`);
      assert.equal(hyphensNoneLines[0], 'softhyphen');
    } finally {
      engine.dispose();
    }
  });

  await test('Goldmine: BiDi <bdo dir="rtl">, text-transform:capitalize punctuation, logical sizing & implicit <body> canvas bg', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      // 1. <bdo dir="rtl">ABCD</bdo> visually reverses to "DCBA"
      const bdoPdf = engine.render('<p>Normal <bdo dir="rtl">ABCD</bdo> end</p>', { pageSize: 'A4' });
      assertValidPdf(bdoPdf, 'Goldmine bdo');
      const bdoStream = extractPageContentStreams(bdoPdf).join('\n');
      assert.ok(bdoStream.includes('(DCBA)'), `expected reversed "(DCBA)" in stream, got snippet: ${bdoStream.slice(0, 400)}`);

      // 2. text-transform: capitalize skips leading punctuation
      const capPdf = engine.render('<p style="text-transform:capitalize">("transform</p>', { pageSize: 'A4' });
      assertValidPdf(capPdf, 'Goldmine capitalize');
      const capStream = extractPageContentStreams(capPdf).join('\n');
      assert.ok(capStream.includes('Transform'), `expected capitalized "Transform" in stream`);

      // 3. Implicit HTML5 <body> (omitted <html>/<body>) propagates yellow canvas bg + logical inline-size/block-size + @page border
      const pagePdf = engine.render(
        '<!DOCTYPE html><style>@page{size:200pt 200pt;margin:10pt;border:2pt solid black}body{margin:0;background:#ffff00}div{inline-size:100pt;block-size:40pt}</style><div>Page</div>'
      );
      assertValidPdf(pagePdf, 'Goldmine implicit body canvas');
      const boxes = extractMediaBoxes(pagePdf);
      assert.equal(boxes.length, 1);
      assert.ok(Math.abs(boxes[0][2] - 200) < 0.1 && Math.abs(boxes[0][3] - 200) < 0.1);
      const pageStream = extractPageContentStreams(pagePdf).join('\n');
      assert.ok(pageStream.includes('1 1 0 rg'), 'expected yellow body canvas fill (1 1 0 rg) on page');
    } finally {
      engine.dispose();
    }
  });

  await test('Render option: tagging is per render and works with landscape and compression flags', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const html = '<h1>Report</h1><p>Summary</p>';
      const options = { pageSize: 'Letter', landscape: true, compress: false };
      const plain = engine.render(html, options);
      const tagged = engine.render(html, { ...options, tagged: true });
      const { text } = assertValidPdf(tagged);
      assert.match(text, /\/StructTreeRoot\b/);
      assert.match(text, /\/MarkInfo\b/);
      assert.doesNotMatch(latin1.decode(plain), /\/(StructTreeRoot|MarkInfo)\b/);
      assert.deepEqual(extractMediaBoxes(tagged), [[0, 0, 792, 612]]);
      assert.match(text, /\bBT\b/, 'compress: false should leave page text operators uncompressed');
      assert.deepEqual(engine.render(html, options), plain);
      assert.deepEqual(engine.render(html, { ...options, tagged: false }), plain);
    } finally {
      engine.dispose();
    }
  });

  await test('Render option: compress: false omits /FlateDecode on page streams & preserves landscape + content', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const rows = Array.from({ length: 40 }, (_, i) => `<tr><td>Row ${i + 1}</td><td>Value ${(i + 1) * 123}</td></tr>`).join('');
      const html = `<!doctype html><html><body><h1>Compression Toggle</h1><table>${rows}</table></body></html>`;

      const compressed = engine.renderDetailed(html, { pageSize: 'A4' });
      const uncompressed = engine.renderDetailed(html, { pageSize: 'A4', compress: false });
      const uncompressedLandscape = engine.renderDetailed(html, {
        pageSize: 'A4',
        landscape: true,
        compress: false,
      });

      assertValidPdf(compressed.pdf, 'compress: true (default)');
      assertValidPdf(uncompressed.pdf, 'compress: false');
      assertValidPdf(uncompressedLandscape.pdf, 'compress: false + landscape: true');

      assert.equal(uncompressed.pageCount, compressed.pageCount, 'page count must match regardless of compress flag');
      assert.ok(
        uncompressed.bytes > compressed.bytes,
        `expected uncompressed PDF (${uncompressed.bytes} B) > compressed PDF (${compressed.bytes} B)`
      );

      // Verify every page content stream in compress: true uses /FlateDecode and in compress: false does NOT
      const getPageContentObjs = (pdf) => {
        const objs = parsePdfObjects(pdf);
        const contentObjs = [];
        for (const obj of objs.values()) {
          if (obj.dict.includes('/Type /Page') && !obj.dict.includes('/Type /Pages')) {
            const m = /\/Contents\s+(\d+)\s+0\s+R/.exec(obj.dict);
            assert.ok(m, 'page missing /Contents reference');
            contentObjs.push(objs.get(Number(m[1])));
          }
        }
        return contentObjs;
      };

      const compStreams = getPageContentObjs(compressed.pdf);
      const rawStreams = getPageContentObjs(uncompressed.pdf);
      assert.equal(rawStreams.length, compStreams.length);
      assert.ok(rawStreams.length >= 1);
      for (const s of compStreams) {
        assert.ok(s.dict.includes('/FlateDecode'), 'default compressed page stream must use /FlateDecode');
      }
      for (const s of rawStreams) {
        assert.ok(!s.dict.includes('/FlateDecode'), 'compress: false page stream must NOT use /FlateDecode');
        assert.ok(s.inflatedText.includes('BT') && s.inflatedText.includes('ET'), 'raw stream must contain readable PDF text ops');
      }
      // Identical logical page content stream bytes once compressed stream is inflated
      for (let i = 0; i < compStreams.length; i++) {
        assert.equal(rawStreams[i].inflatedText, compStreams[i].inflatedText, `page ${i + 1} content stream mismatch`);
      }

      // Verify bit 0 (landscape) + bit 1 (no_compress) work simultaneously
      const landBoxes = extractMediaBoxes(uncompressedLandscape.pdf);
      assert.ok(landBoxes.length >= 1);
      assert.ok(Math.abs(landBoxes[0][2] - 841.89) < 0.05 && Math.abs(landBoxes[0][3] - 595.28) < 0.05);
      for (const s of getPageContentObjs(uncompressedLandscape.pdf)) {
        assert.ok(!s.dict.includes('/FlateDecode'), 'landscape + compress: false page stream must NOT use /FlateDecode');
      }
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 11. GH #11: Quranic / Arabic / Hebrew / BiDi Logical Text Extraction
  // --------------------------------------------------------------------------
  await test('GH #11: Quranic/Arabic/Hebrew/BiDi logical text extraction (pdftotext, -layout, -raw) & attached diacritics', async () => {
    const notoArabic = loadBundledFont('NotoSansArabic-Regular.ttf');
    const notoHebrew = loadBundledFont('NotoSansHebrew-Regular.ttf');
    const html = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 18mm; }
  body { font-family: "Noto Sans Arabic", "IBM Plex Sans", sans-serif; font-size: 14pt; line-height: 2.0; direction: rtl; text-align: right; color: #111; }
  .he { font-family: "Noto Sans Hebrew", "IBM Plex Sans", sans-serif; }
  .ltr { direction: ltr; text-align: left; }
</style></head><body>
  <p>يسٓ ﴿١﴾ وَٱلْقُرْءَانِ ٱلْحَكِيمِ ﴿٢﴾ إِنَّكَ لَمِنَ ٱلْمُرْسَلِينَ ﴿٣﴾</p>
  <p>بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ ﴿١﴾ ٱلْحَمْدُ لِلَّهِ رَبِّ ٱلْعَٰلَمِينَ ﴿٢﴾ ٱهْدِنَا ٱلصِّرَٰطَ ٱلْمُسْتَقِيمَ ﴿٦﴾</p>
  <p class="he">שָׁלוֹם עוֹלָם 2026</p>
  <p>مرحبا World 123 (test)</p>
</body></html>`;

    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'Noto Sans Arabic', weight: 400, style: 'normal', data: notoArabic });
      engine.registerFont({ family: 'Noto Sans Hebrew', weight: 400, style: 'normal', data: notoHebrew });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });

      const res = engine.renderDetailed(html, { pageSize: 'A4' });
      const { text } = assertValidPdf(res.pdf, 'GH #11 Quranic/RTL');
      assert.equal(res.pageCount, 1);
      assert.ok(text.includes('/Subtype /Type0'), 'GH #11: expected embedded Type0 fonts');
      assert.ok(text.includes('/ToUnicode '), 'GH #11: expected /ToUnicode CMaps');

      // Two-pass S1 emission must NOT use Ts baseline shifts that shatter extractor line grouping
      const pageStream = extractPageContentStreams(res.pdf).join('\n');
      assert.ok(!/\bTs\b/.test(pageStream), 'GH #11: expected zero Ts mark-shift operators in content stream');

      // Deterministic re-render check
      const res2 = engine.renderDetailed(html, { pageSize: 'A4' });
      assert.equal(sha256(res2.pdf), sha256(res.pdf), 'GH #11: Quranic render must be deterministic');

      const hasPtt = (() => {
        const r = spawnSync('pdftotext', ['-v'], { encoding: 'utf8', timeout: 5000 });
        return !r.error && (r.status === 0 || (r.stderr && r.stderr.includes('pdftotext')));
      })();
      if (hasPtt) {
        const tmp = mkdtempSync(join(tmpdir(), 'bloodpdf-gh11-sdk-'));
        try {
          const pdfPath = join(tmp, 'gh11.pdf');
          writeFileSync(pdfPath, res.pdf);

          const stripBidi = (s) => s.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g, '').normalize('NFC');
          for (const [mode, extraArgs] of [['default', []], ['-layout', ['-layout']]]) {
            const ptt = spawnSync('pdftotext', ['-enc', 'UTF-8', ...extraArgs, pdfPath, '-'], {
              encoding: 'utf8',
              timeout: 15_000,
            });
            assert.equal(ptt.status, 0, `GH #11 pdftotext ${mode} failed: ${ptt.stderr}`);
            assert.ok(!ptt.stdout.includes('\uFFFD'), `GH #11 pdftotext ${mode} contains U+FFFD`);
            const clean = stripBidi(ptt.stdout);

            // Exact logical searchable Quranic words with attached diacritics (NOT detached before base!)
            const expectedWords = [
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
              'ٱلْحَمْدُ',
              'ٱلْمُسْتَقِيمَ',
              'שָׁלוֹם',
              'עוֹלָם',
              '2026',
              'مرحبا',
              'World 123',
              'test',
            ];
            for (const w of expectedWords) {
              const nw = w.normalize('NFC');
              assert.ok(
                clean.includes(nw),
                `GH #11 pdftotext ${mode} missing logical word ${JSON.stringify(w)} in:\n${clean}`
              );
            }

            // Verify logical reading sequence of the minimal Surah Ya-Sin ayahs 1..3 & markers ١..٣
            const ordered = ['يسٓ', '١', 'وَٱلْقُرْءَانِ', 'ٱلْحَكِيمِ', '٢', 'إِنَّكَ', 'لَمِنَ', 'ٱلْمُرْسَلِينَ', '٣'];
            let prevPos = -1;
            for (const tok of ordered) {
              const idx = clean.indexOf(tok.normalize('NFC'), prevPos + 1);
              assert.ok(
                idx > prevPos,
                `GH #11 pdftotext ${mode}: token ${JSON.stringify(tok)} out of logical order (prev=${prevPos}, idx=${idx})`
              );
              prevPos = idx;
            }

            // Ayah markers must keep opening ornate paren ﴿ before closing ﴾ and never detach leading diacritics
            assert.ok(clean.includes('﴿') && clean.includes('﴾'), `GH #11 ${mode}: missing ornate ayah parentheses`);
            assert.ok(!clean.includes('َوٱ'), `GH #11 ${mode}: fatha detached before waw in وَٱلْقُرْءَانِ`);
            assert.ok(!clean.includes('ِإ'), `GH #11 ${mode}: kasra detached before hamza in إِنَّكَ`);
          }

          // Verify pdftotext -raw exits cleanly, 0 U+FFFD, preserves plain Arabic, BiDi LTR run, and ayah markers
          const pttRaw = spawnSync('pdftotext', ['-enc', 'UTF-8', '-raw', pdfPath, '-'], {
            encoding: 'utf8',
            timeout: 15_000,
          });
          assert.equal(pttRaw.status, 0, `GH #11 pdftotext -raw failed: ${pttRaw.stderr}`);
          assert.ok(!pttRaw.stdout.includes('\uFFFD'), 'GH #11 pdftotext -raw contains U+FFFD');
          const cleanRaw = stripBidi(pttRaw.stdout);
          for (const tok of ['مرحبا', 'World 123 (test)', '2026', '١', '٢', '٣', '﴿', '﴾']) {
            assert.ok(
              cleanRaw.includes(tok),
              `GH #11 pdftotext -raw missing expected token ${JSON.stringify(tok)} in:\n${cleanRaw}`
            );
          }
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 12. GH #13: Table/Row/Cell explicit `height` acts as MINIMUM (CSS 2.1 §17.5.3)
  // --------------------------------------------------------------------------
  await test('GH #13: explicit height:6pt on tr/td/th/table/rowspan expands to fit content with zero row overlap', async () => {
    const html = `<!doctype html>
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
  <table style="border-collapse:collapse;width:300px;height:10pt;margin-top:12pt">
    <tr style="height:6pt">
      <th style="border:1pt solid black;height:6pt;vertical-align:top">TH1<br>TH2<br>TH3</th>
      <td rowspan="2" style="border:1pt solid black;height:6pt">RS1<br>RS2<br>RS3<br>RS4</td>
    </tr>
    <tr style="height:6pt">
      <td style="border:1pt solid black;height:6pt">R2C1</td>
    </tr>
    <tr>
      <td colspan="2" style="border:1pt solid black">After rowspan row</td>
    </tr>
  </table>
</body></html>`;

    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 700, style: 'normal', data: plexSansBold });

      const res = engine.renderDetailed(html);
      assertValidPdf(res.pdf, 'GH #13');
      assert.equal(res.pageCount, 1, `GH #13 expected 1 page, got ${res.pageCount}`);

      // Verify layout geometry directly from PDF content stream:
      // Track absolute text Y across `1 0 0 1 x y Tm` and relative `dx dy Td` inside `BT ... ET`.
      const extractTextYs = (stream) => {
        const ys = [];
        let curY = 0;
        const opRe = /1 0 0 1 ([-\d.]+) ([-\d.]+) Tm|([-\d.]+) ([-\d.]+) Td/g;
        let m;
        while ((m = opRe.exec(stream)) !== null) {
          if (m[2] !== undefined) {
            curY = Number(m[2]);
            ys.push(curY);
          } else {
            curY += Number(m[4]);
            ys.push(curY);
          }
        }
        return ys;
      };
      const streams = extractPageContentStreams(res.pdf);
      assert.equal(streams.length, 1);
      const yPositions = extractTextYs(streams[0]);
      assert.ok(yPositions.length >= 5, `GH #13 expected >= 5 positioned text runs, found ${yPositions.length}`);

      // First 3 lines of Row 1 Col 1 ("line one", "line two", "line three") must have >= 12pt vertical step
      const uniqueRow1Ys = [...new Set(yPositions.slice(0, 4).map((y) => Math.round(y * 10) / 10))].sort((a, b) => b - a);
      assert.ok(uniqueRow1Ys.length >= 3, `GH #13 expected 3 distinct Y baselines in Row 1, got ${JSON.stringify(uniqueRow1Ys)}`);
      const row1Span = uniqueRow1Ys[0] - uniqueRow1Ys[uniqueRow1Ys.length - 1];
      assert.ok(row1Span > 20, `GH #13 Row 1 text vertical span ${row1Span}pt must exceed 6pt height`);

      // Next row ("This row should start below \"line three\".") must sit strictly below "line three" (>= 10pt lower)
      const lineThreeY = uniqueRow1Ys[uniqueRow1Ys.length - 1];
      const belowRowY = yPositions.find((y) => y < lineThreeY - 10);
      assert.ok(
        belowRowY !== undefined,
        `GH #13 next row must start strictly below line three (lineThreeY=${lineThreeY}, allYs=${JSON.stringify(yPositions.slice(0, 10))})`
      );

      // Verify clean extraction and logical ordering via pdftotext (default + -layout)
      const hasPtt = (() => {
        const r = spawnSync('pdftotext', ['-v'], { encoding: 'utf8', timeout: 5000 });
        return !r.error && (r.status === 0 || (r.stderr && r.stderr.includes('pdftotext')));
      })();
      if (hasPtt) {
        const tmp = mkdtempSync(join(tmpdir(), 'bloodpdf-gh13-sdk-'));
        try {
          const pdfPath = join(tmp, 'gh13.pdf');
          writeFileSync(pdfPath, res.pdf);
          const ptt = spawnSync('pdftotext', ['-layout', pdfPath, '-'], { encoding: 'utf8', timeout: 15_000 });
          assert.equal(ptt.status, 0, `GH #13 pdftotext failed: ${ptt.stderr}`);
          const out = ptt.stdout;
          const idx1 = out.indexOf('line one');
          const idx2 = out.indexOf('line two');
          const idx3 = out.indexOf('line three');
          const idxNext = out.indexOf('This row should start below "line three".');
          assert.ok(idx1 >= 0 && idx2 > idx1 && idx3 > idx2 && idxNext > idx3, `GH #13 text order broken:\n${out}`);
          for (const tok of ['TH1', 'TH2', 'TH3', 'RS1', 'RS4', 'R2C1', 'After rowspan row']) {
            assert.ok(out.includes(tok), `GH #13 missing token ${JSON.stringify(tok)} in:\n${out}`);
          }
          // "line three" and "This row should start below" must be on distinct lines (no overlap!)
          const lines = out.split(/\r?\n/);
          const line3Idx = lines.findIndex((l) => l.includes('line three'));
          const nextRowIdx = lines.findIndex((l) => l.includes('This row should start below'));
          assert.ok(line3Idx >= 0 && nextRowIdx > line3Idx, `GH #13 Row 2 overlapped line three:\n${out}`);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 13. GH #12: Multi-page table row / cell fragmentation
  // --------------------------------------------------------------------------
  await test('GH #12: 30-paragraph bordered td splits cleanly across 3 pages + multi-column non-duplication + thead repetition', async () => {
    const makeParas = (n, prefix) =>
      Array.from(
        { length: n },
        (_, i) =>
          `<p style="margin:0 0 8pt 0"><b>${prefix}${i + 1}:</b> Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.</p>`
      ).join('\n');

    const reproA = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: A4; margin: 20mm; }
      body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; }
    </style></head><body>
      <table style="border-collapse:collapse;width:100%">
        <tr><td style="border:1pt solid black;padding:6pt">${makeParas(30, 'P')}</td></tr>
      </table>
    </body></html>`;

    const reproB = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: A4; margin: 20mm; }
      body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; }
    </style></head><body>
      <table style="border-collapse:collapse;width:100%">
        <tr>
          <td style="border:1pt solid black;padding:6pt;width:65%;vertical-align:top">${makeParas(30, 'C1-')}</td>
          <td style="border:1pt solid black;padding:6pt;width:35%;vertical-align:top">${makeParas(2, 'SIBLING-')}</td>
        </tr>
      </table>
    </body></html>`;

    const reproC = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: A4; margin: 20mm; }
      body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 10pt; line-height: 1.4; }
    </style></head><body>
      <table style="border-collapse:collapse;width:100%">
        <thead><tr>
          <th style="border:1pt solid black;padding:6pt;background-color:#dbeafe;text-align:left">HDR-COL-1</th>
          <th style="border:1pt solid black;padding:6pt;background-color:#dbeafe;text-align:left">HDR-COL-2</th>
        </tr></thead>
        <tbody>
          <tr>
            <td style="border:1pt solid black;padding:6pt;background-color:#fef3c7;width:65%;vertical-align:top">${makeParas(30, 'CC-')}</td>
            <td style="border:1pt solid black;padding:6pt;background-color:#dcfce7;width:35%;vertical-align:top">${makeParas(4, 'CR-')}</td>
          </tr>
          <tr>
            <td style="border:1pt solid black;padding:6pt">FINAL-ROW-COL1</td>
            <td style="border:1pt solid black;padding:6pt">FINAL-ROW-COL2</td>
          </tr>
        </tbody>
      </table>
    </body></html>`;

    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 700, style: 'normal', data: plexSansBold });

      const resA = engine.renderDetailed(reproA);
      const resB = engine.renderDetailed(reproB);
      const resC = engine.renderDetailed(reproC);

      assertValidPdf(resA.pdf, 'GH #12 Repro A');
      assertValidPdf(resB.pdf, 'GH #12 Repro B');
      assertValidPdf(resC.pdf, 'GH #12 Repro C');

      assert.equal(resA.pageCount, 3, `GH #12 Repro A expected 3 pages, got ${resA.pageCount}`);
      assert.equal(resB.pageCount, 3, `GH #12 Repro B expected 3 pages, got ${resB.pageCount}`);
      assert.equal(resC.pageCount, 3, `GH #12 Repro C expected 3 pages, got ${resC.pageCount}`);

      // Zero off-page clipping: every text Y in Repro A must fall strictly inside A4 20mm margins [54pt .. 788pt]
      const streamsA = extractPageContentStreams(resA.pdf);
      assert.equal(streamsA.length, 3);
      for (let p = 0; p < streamsA.length; p++) {
        const opRe = /1 0 0 1 ([-\d.]+) ([-\d.]+) Tm|([-\d.]+) ([-\d.]+) Td/g;
        let m;
        let curY = 0;
        let count = 0;
        while ((m = opRe.exec(streamsA[p])) !== null) {
          curY = m[2] !== undefined ? Number(m[2]) : curY + Number(m[4]);
          assert.ok(
            curY >= 54 && curY <= 788,
            `GH #12 Repro A page ${p + 1}: off-page text Y=${curY} outside A4 20mm margin box [54..788]`
          );
          count++;
        }
        assert.ok(count > 0, `GH #12 Repro A page ${p + 1} has no text`);
      }

      const hasPtt = (() => {
        const r = spawnSync('pdftotext', ['-v'], { encoding: 'utf8', timeout: 5000 });
        return !r.error && (r.status === 0 || (r.stderr && r.stderr.includes('pdftotext')));
      })();
      if (hasPtt) {
        const tmp = mkdtempSync(join(tmpdir(), 'bloodpdf-gh12-sdk-'));
        try {
          const extractPages = (pdfBytes, name) => {
            const p = join(tmp, `${name}.pdf`);
            writeFileSync(p, pdfBytes);
            const r = spawnSync('pdftotext', ['-enc', 'UTF-8', p, '-'], { encoding: 'utf8', timeout: 15_000 });
            assert.equal(r.status, 0, `pdftotext ${name} failed: ${r.stderr}`);
            return r.stdout.split('\f').slice(0, -1);
          };

          // Repro A: all 30 paragraphs extractable across pages 1..3 in order
          const pagesA = extractPages(resA.pdf, 'repro-a');
          assert.equal(pagesA.length, 3, `Repro A expected 3 extracted pages, got ${pagesA.length}`);
          const allA = pagesA.join('\n');
          let lastIdx = -1;
          for (let i = 1; i <= 30; i++) {
            const tok = `P${i}:`;
            const idx = allA.indexOf(tok, lastIdx + 1);
            assert.ok(idx > lastIdx, `GH #12 Repro A missing or out-of-order paragraph ${tok}`);
            lastIdx = idx;
          }
          assert.ok(pagesA[0].includes('P1:'), 'Repro A page 1 missing P1:');
          assert.ok(pagesA[1].includes('P15:'), 'Repro A page 2 missing P15:');
          assert.ok(pagesA[2].includes('P30:'), 'Repro A page 3 missing P30:');

          // Repro B: short sibling column appears ONLY on page 1 (zero duplication on pages 2-3!)
          const pagesB = extractPages(resB.pdf, 'repro-b');
          assert.equal(pagesB.length, 3);
          assert.ok(pagesB[0].includes('SIBLING-1:') && pagesB[0].includes('SIBLING-2:'), 'Repro B page 1 missing sibling cells');
          assert.ok(!pagesB[1].includes('SIBLING-1:') && !pagesB[1].includes('SIBLING-2:'), 'Repro B page 2 duplicated short sibling!');
          assert.ok(!pagesB[2].includes('SIBLING-1:') && !pagesB[2].includes('SIBLING-2:'), 'Repro B page 3 duplicated short sibling!');
          const allB = pagesB.join('\n');
          for (let i = 1; i <= 30; i++) {
            assert.ok(allB.includes(`C1-${i}:`), `GH #12 Repro B missing C1-${i}:`);
          }

          // Repro C: <thead> repeats on every continuation page, all 30 CC- & 4 CR- paragraphs present once, final row on page 3
          const pagesC = extractPages(resC.pdf, 'repro-c');
          assert.equal(pagesC.length, 3);
          for (let p = 0; p < 3; p++) {
            assert.ok(pagesC[p].includes('HDR-COL-1') && pagesC[p].includes('HDR-COL-2'), `Repro C page ${p + 1} missing repeated <thead>`);
          }
          assert.ok(pagesC[0].includes('CR-1:') && pagesC[0].includes('CR-4:'), 'Repro C page 1 missing CR-1..4');
          assert.ok(!pagesC[1].includes('CR-1:') && !pagesC[2].includes('CR-1:'), 'Repro C duplicated CR-1 on continuation pages');
          assert.ok(pagesC[2].includes('FINAL-ROW-COL1') && pagesC[2].includes('FINAL-ROW-COL2'), 'Repro C page 3 missing final row');
          const allC = pagesC.join('\n');
          for (let i = 1; i <= 30; i++) {
            assert.ok(allC.includes(`CC-${i}:`), `GH #12 Repro C missing CC-${i}:`);
          }
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
    } finally {
      engine.dispose();
    }
  });

  // --------------------------------------------------------------------------
  // 14. GH #15: Block-in-inline splitting (CSS 2.1 §9.2.1.1)
  // --------------------------------------------------------------------------
  await test('GH #15: block-in-inline splitting preserves <ol> markers, line breaks, nested inlines & <a href> block links', async () => {
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 10mm; }
  body { margin: 0; font-family: "IBM Plex Sans", sans-serif; font-size: 12pt; line-height: 1.4; color: #111; }
</style></head><body>
  <div>
    <ol><li>First item</li><li>Second item</li></ol>
  </div>
  <div>
    <strong>Intro text: <br /><ol><li>First item</li><li>Second item</li></ol></strong>
  </div>
  <div>
    <span style="color:#b00">before <div>block one</div><div>block two</div> after</span>
  </div>
  <div>
    <span style="color:#06c"><em>outer <ol><li>Nested A</li><li>Nested B</li></ol> tail</em></span>
  </div>
  <div>
    <a href="https://example.com/block-link">link before <div style="padding:4px;border:1px solid #999">clickable block</div> link after</a>
  </div>
</body></html>`;

    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 700, style: 'normal', data: plexSansBold });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'italic', data: plexSansItalic });

      const res = engine.renderDetailed(html);
      const { text } = assertValidPdf(res.pdf, 'GH #15');
      assert.equal(res.pageCount, 1, `GH #15 expected 1 page, got ${res.pageCount}`);

      // Verify <a href> link annotations cover split inline segments AND the block child
      const linkUriMatches = text.match(/\/URI\s*\(https:\/\/example\.com\/block-link\)/g) || [];
      assert.ok(
        linkUriMatches.length >= 3,
        `GH #15 expected >= 3 /URI annotations for split <a href> (before + block + after), found ${linkUriMatches.length}`
      );

      // Verify <br /> before <ol> produces NO extra blank line vs no <br />
      const noBrHtml = `<!doctype html><html><head><style>@page{size:A4;margin:10mm;}body{margin:0;font-family:"IBM Plex Sans",sans-serif;font-size:12pt;line-height:1.4;}</style></head><body><strong>Intro text:<ol><li>First item</li><li>Second item</li></ol></strong></body></html>`;
      const oneBrHtml = `<!doctype html><html><head><style>@page{size:A4;margin:10mm;}body{margin:0;font-family:"IBM Plex Sans",sans-serif;font-size:12pt;line-height:1.4;}</style></head><body><strong>Intro text: <br /><ol><li>First item</li><li>Second item</li></ol></strong></body></html>`;
      const extractMinY = (pdfBytes) => {
        const s = extractPageContentStreams(pdfBytes)[0];
        const ys = [];
        let curY = 0;
        const opRe = /1 0 0 1 ([-\d.]+) ([-\d.]+) Tm|([-\d.]+) ([-\d.]+) Td/g;
        let m;
        while ((m = opRe.exec(s)) !== null) {
          curY = m[2] !== undefined ? Number(m[2]) : curY + Number(m[4]);
          ys.push(curY);
        }
        return Math.min(...ys);
      };
      const minYNoBr = extractMinY(engine.render(noBrHtml));
      const minYOneBr = extractMinY(engine.render(oneBrHtml));
      assert.ok(
        Math.abs(minYNoBr - minYOneBr) < 0.5,
        `GH #15 trailing <br /> before <ol> added bogus blank line (noBr minY=${minYNoBr}, oneBr minY=${minYOneBr})`
      );

      const hasPtt = (() => {
        const r = spawnSync('pdftotext', ['-v'], { encoding: 'utf8', timeout: 5000 });
        return !r.error && (r.status === 0 || (r.stderr && r.stderr.includes('pdftotext')));
      })();
      if (hasPtt) {
        const tmp = mkdtempSync(join(tmpdir(), 'bloodpdf-gh15-sdk-'));
        try {
          const pdfPath = join(tmp, 'gh15.pdf');
          writeFileSync(pdfPath, res.pdf);
          const ptt = spawnSync('pdftotext', ['-layout', pdfPath, '-'], { encoding: 'utf8', timeout: 15_000 });
          assert.equal(ptt.status, 0, `GH #15 pdftotext failed: ${ptt.stderr}`);
          const lines = ptt.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0);

          // Control <ol> AND <strong>-wrapped <ol> must BOTH emit "1. First item" and "2. Second item"
          const firstItemLines = lines.filter((l) => /1\.\s+First item/.test(l));
          const secondItemLines = lines.filter((l) => /2\.\s+Second item/.test(l));
          assert.equal(
            firstItemLines.length,
            2,
            `GH #15 expected 2 "1. First item" lines (control + <strong>), got ${firstItemLines.length} in:\n${ptt.stdout}`
          );
          assert.equal(
            secondItemLines.length,
            2,
            `GH #15 expected 2 "2. Second item" lines (control + <strong>), got ${secondItemLines.length} in:\n${ptt.stdout}`
          );

          // Verify exact ordering and separate lines for every fragment
          const expectedOrderedLines = [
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
            /1\.\s+Nested A/,
            /2\.\s+Nested B/,
            /^tail$/,
            /^link before$/,
            /^clickable block$/,
            /^link after$/,
          ];
          let cursor = -1;
          for (const pat of expectedOrderedLines) {
            const idx = lines.findIndex((l, i) => i > cursor && pat.test(l));
            assert.ok(
              idx > cursor,
              `GH #15 expected separate line matching ${pat} after line ${cursor}, actual lines:\n${lines.join('\n')}`
            );
            cursor = idx;
          }
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
    } finally {
      engine.dispose();
    }
  });

  await test('GH #10: headerTemplate / footerTemplate on every page with pageNumber, totalPages & title', async () => {
    const engine = await createEngine();
    try {
      const html =
        '<title>Ledger</title>' +
        '<p style="break-after:page">one</p><p style="break-after:page">two</p><p>three</p>';
      const headerTemplate = '<div style="font-size:9pt">H <b class="title"></b></div>';
      const footerTemplate =
        '<div style="font-size:9pt">P<span class="pageNumber"></span> of <span class="totalPages"></span></div>';
      const plain = engine.render(html, { compress: false });
      const { pdf, pageCount } = engine.renderDetailed(html, {
        compress: false,
        headerTemplate,
        footerTemplate,
      });
      assertValidPdf(pdf, 'templates');
      assert.equal(pageCount, 3);
      const text = latin1.decode(pdf);
      assert.equal(text.split('Ledger) Tj').length - 1, 3, 'the header is on all 3 pages');
      for (const n of [1, 2, 3]) assert.ok(text.includes(`P${n} of 3`), `footer of page ${n}`);

      // They belong to one call: the next render of the same engine carries none
      assert.equal(sha256(engine.render(html, { compress: false })), sha256(plain));
      // Omitted, null and empty all mean no template
      assert.equal(
        sha256(engine.render(html, { compress: false, headerTemplate: '', footerTemplate: null })),
        sha256(plain)
      );
      assert.throws(() => engine.render(html, { headerTemplate: 5 }), TypeError);

      // An image registered by name, and the async entry point, give the same bytes
      engine.registerImage('logo.png', buildSyntheticRgbaPng(4, 4));
      const o = { headerTemplate: '<img src="logo.png" style="width:20mm">', footerTemplate };
      const sync = engine.render(html, o);
      assert.equal((latin1.decode(sync).match(/\/Subtype \/Image/g) || []).length, 2, 'image + SMask, once');
      assert.equal(sha256(await engine.renderAsync(html, o)), sha256(sync));
    } finally {
      engine.dispose();
    }
  });

  await test('GH #17, #22-#24, #30-#35: permanent E2E regression tests for all 10 issues', async () => {
    const extractTextCoords = (pdfBytes) => {
      const s = latin1.decode(pdfBytes);
      const out = [];
      let x = 0;
      let y = 0;
      for (const line of s.split(/\r?\n/)) {
        const tm = line.match(/^1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm$/);
        if (tm) {
          x = parseFloat(tm[1]);
          y = parseFloat(tm[2]);
          continue;
        }
        const td = line.match(/^(-?[\d.]+) (-?[\d.]+) Td$/);
        if (td) {
          x += parseFloat(td[1]);
          y += parseFloat(td[2]);
          continue;
        }
        const tj = line.match(/^\((.*)\) Tj$/);
        if (tj) out.push({ text: tj[1], x, y });
      }
      return out;
    };

    const engine = await createEngine();
    try {
      // #31: bare unsupported pseudo-elements must not act as universal selector
      const r31 = engine.renderDetailed(
        '<style>::placeholder { display: flex } ::-webkit-datetime-edit { display: inline-flex }</style>' +
          '<div><p>ParaOne</p><p>ParaTwo</p><p>ParaThree</p></div>',
        { compress: false }
      );
      assertValidPdf(r31.pdf, 'gh31');
      const c31 = extractTextCoords(r31.pdf).filter((e) => /^Para(?:One|Two|Three)$/.test(e.text));
      assert.equal(c31.length, 3, 'gh31 expected 3 paragraphs');
      assert.ok(c31[0].y > c31[1].y + 5 && c31[1].y > c31[2].y + 5, 'gh31 paragraphs must stack vertically');

      // #30: table inside display:table wrapper renders
      const r30 = engine.renderDetailed(
        '<h1>Before</h1><figure style="display:table"><table><tr><td>RowOne</td></tr><tr><td>RowTwo</td></tr></table></figure><h1>After</h1>',
        { compress: false }
      );
      assertValidPdf(r30.pdf, 'gh30');
      const t30 = latin1.decode(r30.pdf);
      assert.ok(t30.includes('RowOne') && t30.includes('RowTwo'), 'gh30 inner table rows must render');

      // #17: spanning cell fixed widths must not override percentage widths and collapse column E
      const r17 = engine.renderDetailed(
        '<table width="600" style="width:100%;border-collapse:collapse">' +
          '<tr><td colspan="2" style="width:20%;border:1px solid #000">A</td>' +
          '<td colspan="2" style="width:20%;border:1px solid #000">B</td>' +
          '<td colspan="2" style="width:20%;border:1px solid #000">C</td>' +
          '<td colspan="2" style="width:20%;border:1px solid #000">D</td>' +
          '<td style="width:20%;border:1px solid #000">E</td></tr>' +
          '<tr><td colspan="3" style="width:150pt;border:1px solid #000">F</td>' +
          '<td colspan="2" style="width:110pt;border:1px solid #000">G</td>' +
          '<td colspan="2" style="width:115pt;border:1px solid #000">H</td>' +
          '<td colspan="2" style="width:170pt;border:1px solid #000">I</td></tr></table>',
        { compress: false }
      );
      assertValidPdf(r17.pdf, 'gh17');
      const c17 = Object.fromEntries(extractTextCoords(r17.pdf).map((e) => [e.text, e.x]));
      for (const lbl of ['A', 'B', 'C', 'D', 'E']) {
        assert.ok(Number.isFinite(c17[lbl]), `gh17 expected cell ${lbl}`);
      }
      const stepAB = c17.B - c17.A;
      const stepDE = c17.E - c17.D;
      assert.ok(Math.abs(stepAB - stepDE) < 5, `gh17 cells A-E should be evenly spaced (${stepAB} vs ${stepDE})`);

      // #33: max-height on img preserves aspect ratio (100x200 PNG with max-height:100px -> 37.5pt x 75pt)
      const png100x200 =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAASklEQVR42u3NMQ0AAAgDsPnXg0As7OIgrYFmDkQikUgkEolEIpFIJBKJRCKRSCQSiUQikUgkEolEIpFIJJIHCQAAAAAAAAAAAFBZvz541kR8CpwAAAAASUVORK5CYII=';
      const r33 = engine.renderDetailed(
        `<img style="display:block;max-height:100px" src="${png100x200}">`,
        { compress: false }
      );
      assertValidPdf(r33.pdf, 'gh33');
      const t33 = latin1.decode(r33.pdf);
      const cm33 = t33.match(/([\d.]+) 0 0 ([\d.]+) [\d.]+ [\d.]+ cm\n\/Im\d+ Do/);
      assert.ok(cm33, 'gh33 expected image cm');
      assert.ok(Math.abs(parseFloat(cm33[1]) - 37.5) < 0.5 && Math.abs(parseFloat(cm33[2]) - 75.0) < 0.5, `gh33 expected 37.5x75pt got ${cm33[1]}x${cm33[2]}`);

      // #34: SVG <img> with only height set preserves 2:1 aspect ratio (200x100 SVG at height:50px -> 75pt x 37.5pt)
      const svg200x100 =
        'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyMDAiIGhlaWdodD0iMTAwIiB2aWV3Qm94PSIwIDAgMjAwIDEwMCI+PHJlY3Qgd2lkdGg9IjIwMCIgaGVpZ2h0PSIxMDAiIGZpbGw9Im5hdnkiLz48L3N2Zz4=';
      const r34 = engine.renderDetailed(`<img style="height:50px" src="${svg200x100}">`, { compress: false });
      assertValidPdf(r34.pdf, 'gh34');
      const t34 = latin1.decode(r34.pdf);
      assert.ok(/75(?:\.0+)? 37\.5 re/.test(t34), 'gh34 expected 75pt x 37.5pt SVG rect');

      // #22: SVG gradient stroke emits PDF Pattern shading stroke
      const r22 = engine.renderDetailed(
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="60" viewBox="0 0 300 60">' +
          '<defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs>' +
          '<path d="M10 10C100 10 200 50 290 50" fill="none" stroke="url(#g)" stroke-width="16"/></svg>',
        { compress: false }
      );
      assertValidPdf(r22.pdf, 'gh22');
      const t22 = latin1.decode(r22.pdf);
      assert.ok(t22.includes('/Pattern CS') && t22.includes('SCN'), 'gh22 expected /Pattern CS + SCN gradient stroke');

      // #23: SVG clipPath with zero-height rect clips completely (red stroke must not appear)
      const r23 = engine.renderDetailed(
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="60" viewBox="0 0 300 60">' +
          '<defs><clipPath id="c"><rect x="0" y="60" width="300" height="0"/></clipPath></defs>' +
          '<path d="M10 30H290" fill="none" stroke="#080" stroke-width="16"/>' +
          '<path d="M10 30H290" fill="none" stroke="#f00" stroke-width="16" clip-path="url(#c)"/></svg>',
        { compress: false }
      );
      assertValidPdf(r23.pdf, 'gh23');
      const t23 = latin1.decode(r23.pdf);
      assert.ok(!t23.includes('1 0 0 RG'), 'gh23 red clipped path must not be drawn');

      // #24: SVG <text fill="none" stroke="#fff" stroke-width="5"> emits 1 Tr stroke-only text
      const r24 = engine.renderDetailed(
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="60" viewBox="0 0 300 60">' +
          '<text x="150" y="40" font-size="30" text-anchor="middle" fill="none" stroke="#fff" stroke-width="5">Label</text></svg>',
        { compress: false }
      );
      assertValidPdf(r24.pdf, 'gh24');
      const t24 = latin1.decode(r24.pdf);
      assert.ok(t24.includes('1 Tr') && t24.includes('(Label) Tj'), 'gh24 expected stroked SVG text with 1 Tr');

      // #32: list marker preserved when bare-text <li> splits across pages
      const longClause = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. '.repeat(20);
      const r32 = engine.renderDetailed(
        `<div style="height:225mm"></div><ol start="8"><li>Short item.</li><li>${longClause}</li><li>Last item.</li></ol>`,
        { compress: false }
      );
      assertValidPdf(r32.pdf, 'gh32');
      assert.ok(r32.pageCount >= 2, 'gh32 expected split across >=2 pages');
      const t32 = latin1.decode(r32.pdf);
      assert.ok(
        t32.includes('(8. ) Tj') && t32.includes('(9. ) Tj') && t32.includes('(10. ) Tj'),
        'gh32 markers 8., 9., 10. must all render'
      );

      // #35: RTL ordered list markers render on the right side (x > 400pt on A4), not at left (~52pt)
      const r35 = engine.renderDetailed(
        '<!doctype html><html lang="he" dir="rtl"><body><section style="direction:rtl"><p>Intro</p>' +
          '<ol style="margin:0;padding:0 1.5rem"><li>First item</li><li>Second item</li><li>Third item<ol><li>Nested</li></ol></li></ol>' +
          '</section></body></html>',
        { pageSize: 'A4', margin: { top: '40px', bottom: '72px', left: '56px', right: '56px' }, compress: false }
      );
      assertValidPdf(r35.pdf, 'gh35');
      const markerXs = extractTextCoords(r35.pdf)
        .filter((e) => e.text === '.1' || e.text === '1.')
        .map((e) => e.x);
      assert.ok(markerXs.length >= 2, `gh35 expected outer and nested marker 1, got ${markerXs.length}`);
      for (const x of markerXs) {
        assert.ok(x > 400, `gh35 RTL marker must sit on right side (>400pt), got x=${x}`);
      }
      assert.ok(markerXs[1] < markerXs[0] - 10, `gh35 nested RTL marker (${markerXs[1]}) must inset left from outer (${markerXs[0]})`);
    } finally {
      engine.dispose();
    }
  });

  console.log(`\nbloodpdf SDK tests PASSED (${passed}/${passed})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
