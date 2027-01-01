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
 * Build an opaque RGB PNG (color type 2, 8-bit) of pseudo-random pixels: its IDAT barely
 * compresses, so the file is about `width * height * 3` bytes (the engine keeps it as it is).
 */
function buildNoisyRgbPng(width, height) {
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const rowStride = 1 + width * 3;
  const raw = new Uint8Array(rowStride * height);
  let seed = 12345;
  for (let i = 0; i < raw.length; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    raw[i] = i % rowStride === 0 ? 0 : seed >>> 24;
  }
  const z = deflateSync(raw, { level: 1 });
  const half = z.length >> 1;
  const chunks = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdrData),
    makePngChunk('IDAT', z.subarray(0, half)),
    makePngChunk('IDAT', z.subarray(half)),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  return Uint8Array.from(Buffer.concat(chunks));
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

  await test('Unit helper: resolvePageSize supports A0..A6/Letter/Legal/Tabloid/Ledger, custom strings & objects & rejects unknown', async () => {
    assert.deepEqual(resolvePageSize(undefined), { width: 0, height: 0 });
    assert.deepEqual(resolvePageSize('A0'), PAGE_SIZES.A0);
    assert.deepEqual(resolvePageSize('A1'), PAGE_SIZES.A1);
    assert.deepEqual(resolvePageSize('A2'), PAGE_SIZES.A2);
    assert.deepEqual(resolvePageSize('A3'), PAGE_SIZES.A3);
    assert.deepEqual(resolvePageSize('A4'), PAGE_SIZES.A4);
    assert.deepEqual(resolvePageSize('a4'), PAGE_SIZES.A4);
    assert.deepEqual(resolvePageSize('A5'), PAGE_SIZES.A5);
    assert.deepEqual(resolvePageSize('A6'), PAGE_SIZES.A6);
    assert.deepEqual(resolvePageSize('Letter'), PAGE_SIZES.Letter);
    assert.deepEqual(resolvePageSize('Legal'), PAGE_SIZES.Legal);
    assert.deepEqual(resolvePageSize('Tabloid'), PAGE_SIZES.Tabloid);
    assert.deepEqual(resolvePageSize('Ledger'), PAGE_SIZES.Ledger);

    const custom = resolvePageSize({ width: '100mm', height: '150mm' });
    assert.ok(Math.abs(custom.width - (100 * 72) / 25.4) < 1e-6);
    assert.ok(Math.abs(custom.height - (150 * 72) / 25.4) < 1e-6);

    const customStr = resolvePageSize('100mm,50mm');
    assert.ok(Math.abs(customStr.width - (100 * 72) / 25.4) < 1e-6);
    assert.ok(Math.abs(customStr.height - (50 * 72) / 25.4) < 1e-6);

    assert.throws(() => resolvePageSize('B99'), TypeError);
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

  await test('Wasm auto-load: a bundled SDK finds an inlined Wasm, or says how to pass it, and hides Node builtins from bundlers', async () => {
    const source = readFileSync(join(__dirname, 'index.mjs'), 'utf8');
    // Bundlers resolve literal specifiers, and fail on 'node:' when they build for a browser.
    assert.doesNotMatch(source, /\bimport\(\s*['"`]node:/);

    const dir = mkdtempSync(join(tmpdir(), 'bloodpdf-bundle-'));
    try {
      const cases = {
        'moved.mjs': source,
        // What esbuild makes of import.meta in a CommonJS bundle
        'commonjs.mjs': source.replaceAll('import.meta.url', '({}).url'),
      };
      for (const [name, code] of Object.entries(cases)) {
        const file = join(dir, name);
        writeFileSync(file, code);
        const sdk = await import(pathToFileURL(file).href);
        await assert.rejects(
          () => sdk.createEngine(),
          (err) => err instanceof sdk.BloodPdfError && err.message.includes('bloodpdf/bloodpdf.wasm') && err.cause !== undefined
        );
        const engine = await sdk.createEngine(rawWasmBytes);
        assert.equal(engine.renderDetailed('<p>Bundled</p>').pageCount, 1);
        engine.dispose();
      }
      // Vite inlines the file.
      const inlined = join(dir, 'inlined.mjs');
      writeFileSync(inlined, source.replace("'./bloodpdf.wasm'", `'data:application/wasm;base64,${rawWasmBytes.toString('base64')}'`));
      const { createEngine: createInlined } = await import(pathToFileURL(inlined).href);
      (await createInlined()).dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
        // The SDK renders through bloodpdf_render_input when the module has it (staged input).
        bloodpdf_render_input: () => {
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

  await test('Engine lifecycle: registered fonts stay available in a render with options.fonts', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'Body', data: plexSansRegular });
      engine.registerFont({ family: 'Shared', data: plexSansRegular });
      const fontsIn = (family, fonts) => {
        const pdf = latin1.decode(engine.render(`<p style="font-family:'${family}'">Text</p>`, { fonts, compress: false }));
        return [...new Set(pdf.match(/IBMPlex(?:Sans|Mono)/g))];
      };
      const fonts = [
        { family: 'Code', data: plexMonoRegular },
        { family: 'Shared', data: plexMonoRegular },
      ];
      assert.deepEqual(fontsIn('Body', fonts), ['IBMPlexSans']);
      assert.deepEqual(fontsIn('Code', fonts), ['IBMPlexMono']);
      // The font of the call wins, and only for that call.
      assert.deepEqual(fontsIn('Shared', fonts), ['IBMPlexMono']);
      assert.deepEqual(fontsIn('Shared'), ['IBMPlexSans']);
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: unrelated options.fonts does not hijack sans-serif/default fallback while same-family overrides (#160)', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'IBM Plex Sans', weight: 400, style: 'italic', data: plexSansItalic });
      engine.registerFont({ family: 'Shared', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'Shared', weight: 700, style: 'normal', data: plexSansBold });

      const perCall = [
        // Proportional (non-mono) unrelated per-call font must not hijack `sans-serif` or default fallback
        { family: 'CustomBadge', weight: 400, style: 'normal', data: plexSansItalic },
        { family: 'Shared', weight: 400, style: 'normal', data: plexMonoRegular },
      ];
      const fontsInHtml = (html, fonts) => {
        const pdf = latin1.decode(engine.render(html, { fonts, compress: false }));
        return [...new Set(pdf.match(/IBMPlex(?:Sans(?:-Bold|-Italic)?|Mono)/g) || [])];
      };

      // Unrelated per-call font must NOT hijack generic `sans-serif` or unstyled default body text
      assert.deepEqual(
        fontsInHtml('<p style="font-family:sans-serif">Generic sans</p>', perCall),
        ['IBMPlexSans']
      );
      assert.deepEqual(fontsInHtml('<p>Default body</p>', perCall), ['IBMPlexSans']);

      // Persistent italic variant remains italic when per-call options.fonts is passed
      const italicFonts = fontsInHtml(
        '<p style="font-family:\'IBM Plex Sans\',sans-serif">Regular <em>Italic</em></p>',
        perCall
      );
      assert.ok(italicFonts.includes('IBMPlexSans-Italic'), `expected IBMPlexSans-Italic, got ${italicFonts}`);
      assert.ok(!italicFonts.includes('IBMPlexMono'), `unexpected IBMPlexMono in ${italicFonts}`);

      // Explicit per-call font still works, same-family normal overrides, and persistent bold remains usable
      assert.deepEqual(
        fontsInHtml('<p style="font-family:\'CustomBadge\'">Badge</p>', perCall),
        ['IBMPlexSans-Italic']
      );
      assert.deepEqual(
        fontsInHtml('<p style="font-family:\'Shared\'">Override</p>', perCall),
        ['IBMPlexMono']
      );
      assert.deepEqual(
        fontsInHtml('<p style="font-family:\'Shared\';font-weight:700">Bold</p>', perCall),
        ['IBMPlexSans-Bold']
      );
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: primary persistent font is not demoted behind secondary persistent font on per-call override', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerFont({ family: 'PrimarySans', weight: 400, style: 'normal', data: plexSansRegular });
      engine.registerFont({ family: 'SecondarySans', weight: 400, style: 'normal', data: plexSansItalic });

      const fontsInHtml = (html, fonts) => {
        const pdf = latin1.decode(engine.render(html, { fonts, compress: false }));
        return [...new Set(pdf.match(/IBMPlex(?:Sans(?:-Bold|-Italic)?|Mono)/g) || [])];
      };

      const fonts400 = fontsInHtml('<p>Hello World</p>', [
        { family: 'PrimarySans', weight: 400, data: plexSansBold },
      ]);
      assert.ok(
        fonts400.includes('IBMPlexSans-Bold'),
        `expected IBMPlexSans-Bold for weight 400 override, got ${fonts400}`
      );
      assert.ok(
        !fonts400.includes('IBMPlexSans-Italic'),
        `SecondarySans (IBMPlexSans-Italic) must not jump ahead of PrimarySans, got ${fonts400}`
      );

      const fonts700 = fontsInHtml('<p>Hello World</p>', [
        { family: 'PrimarySans', weight: 700, data: plexSansBold },
      ]);
      assert.ok(
        !fonts700.includes('IBMPlexSans-Italic'),
        `SecondarySans (IBMPlexSans-Italic) must not jump ahead of PrimarySans on weight 700 override, got ${fonts700}`
      );
    } finally {
      engine.dispose();
    }
  });

  await test('Engine lifecycle: quoted vs unquoted family names match on per-call options.fonts override', async () => {
    const fontsInHtml = (engine, html, fonts) => {
      const pdf = latin1.decode(engine.render(html, { fonts, compress: false }));
      return [...new Set(pdf.match(/IBMPlex(?:Sans(?:-Bold|-Italic)?|Mono)/g) || [])];
    };

    const e1 = await createEngine(rawWasmBytes);
    try {
      e1.registerFont({ family: '"Brand"', weight: 400, data: plexSansRegular });
      const fonts = fontsInHtml(e1, '<p style="font-family: Brand">Hello World</p>', [
        { family: 'Brand', weight: 400, data: plexSansBold },
      ]);
      assert.ok(
        fonts.includes('IBMPlexSans-Bold'),
        `expected IBMPlexSans-Bold for unquoted per-call override of quoted persistent family, got ${fonts}`
      );
      assert.ok(
        !fonts.includes('IBMPlexSans'),
        `regular IBMPlexSans must not override per-call IBMPlexSans-Bold, got ${fonts}`
      );
    } finally {
      e1.dispose();
    }

    const e2 = await createEngine(rawWasmBytes);
    try {
      e2.registerFont({ family: 'Brand', weight: 400, data: plexSansRegular });
      const fonts = fontsInHtml(e2, '<p style="font-family: Brand">Hello World</p>', [
        { family: "'Brand'", weight: 400, data: plexSansBold },
      ]);
      assert.ok(
        fonts.includes('IBMPlexSans-Bold'),
        `expected IBMPlexSans-Bold for quoted per-call override of unquoted persistent family, got ${fonts}`
      );
      assert.ok(
        !fonts.includes('IBMPlexSans'),
        `regular IBMPlexSans must not override per-call IBMPlexSans-Bold, got ${fonts}`
      );
    } finally {
      e2.dispose();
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
  await test('Render option: pageSize A0..A6, Letter, Legal, Tabloid, Ledger & custom emit Chrome 300-DPI /MediaBox dimensions', async () => {
    const html = '<h1>Geometry</h1><p>MediaBox exact dimension verification.</p>';
    const cases = [
      { pageSize: 'A0', w: 2383.92, h: 3371.04 },
      { pageSize: 'A1', w: 1684.08, h: 2383.92 },
      { pageSize: 'A2', w: 1191.12, h: 1684.08 },
      { pageSize: 'A3', w: 841.92, h: 1191.12 },
      { pageSize: 'A4', w: 595.92, h: 841.92 },
      { pageSize: 'A5', w: 420.0, h: 595.92 },
      { pageSize: 'A6', w: 298.08, h: 420.0 },
      { pageSize: 'Letter', w: 612.0, h: 792.0 },
      { pageSize: 'Legal', w: 612.0, h: 1008.0 },
      { pageSize: 'Tabloid', w: 792.0, h: 1224.0 },
      { pageSize: 'Ledger', w: 1224.0, h: 792.0 },
      { pageSize: '100mm,50mm', w: 283.92, h: 142.08 },
      { pageSize: { width: 400, height: 600 }, w: 400.08, h: 600.0 },
    ];

    const engine = await createEngine(rawWasmBytes);
    try {
      for (const c of cases) {
        const pdf = engine.render(html, { pageSize: c.pageSize, landscape: false, margin: '5mm' });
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
      { pageSize: 'A4', w: 841.92, h: 595.92 },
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

  await test('Render option: preferCssPageSize controls @page { size } vs pageSize (GH #100)', async () => {
    const html = '<!doctype html><style>@page { size: 50mm 100mm }</style><p>Hi</p>';
    const engine = await createEngine(rawWasmBytes);
    try {
      const cssWins = engine.render(html, { pageSize: 'A4' });
      const [, , w1, h1] = extractMediaBoxes(cssWins)[0];
      assert.ok(Math.abs(w1 - 142.08) < 0.05 && Math.abs(h1 - 282.96) < 0.05, `default CSS size: got ${w1}x${h1}`);

      const optWins = engine.render(html, { pageSize: 'A4', preferCssPageSize: false });
      const [, , w2, h2] = extractMediaBoxes(optWins)[0];
      assert.ok(Math.abs(w2 - 595.92) < 0.05 && Math.abs(h2 - 841.92) < 0.05, `preferCssPageSize=false: got ${w2}x${h2}`);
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
    assert.ok(text.includes('/Creator (bloodpdf 1.8.2)'), 'Missing /Creator metadata');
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

  await test('Nested grids and columns, and a container in a table, fit the Wasm stack', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      for (const html of [
        `<style>main,article{display:grid;grid-template-columns:1fr 1fr}div{display:flex;flex-direction:column;min-height:20px}</style>
          <main><article><div><div><div><div><p>Text</p></div></div></div></div></article></main>`,
        '<style>div{container-type:inline-size}</style><table><tr><td><div>Text</div></td></tr></table>',
      ]) {
        const { pdf } = engine.renderDetailed(`<!doctype html>${html}`);
        assertValidPdf(pdf, 'nested boxes');
        assert.ok(extractPageContentStreams(pdf).some((s) => s.includes('Text')));
      }
    } finally {
      engine.dispose();
    }
  });

  await test('70 nested flex rows with an aspect-ratio fit the Wasm stack', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const { pdf } = engine.renderDetailed(`<!doctype html><style>section{display:flex;flex-direction:column}article{flex:1;min-height:0}div{display:flex;aspect-ratio:2}</style>
        <section><article>${'<div>'.repeat(70)}Deep${'</div>'.repeat(70)}</article></section>`);
      assert.ok(extractPageContentStreams(pdf).some((s) => s.includes('Deep')));
    } finally {
      engine.dispose();
    }
  });

  await test('measure: page, border box and overflow of the elements with the attribute, as in Chrome', async () => {
    const engine = await createEngine(rawWasmBytes);
    const box = (w, h, more = '') => `<div style="width:${w}px;height:${h}px;${more}"></div>`;
    const html = `<!DOCTYPE html><style>@page{size:600px 400px;margin:20px}body{margin:0}div{flex:none}</style>
      <div data-m="fits" style="width:100px;height:40px;padding:5px;border:2px solid">${box(50, 40)}</div>
      <div data-m="cut" style="width:100px;height:40px;padding:5px;overflow:hidden">${box(50, 60)}</div>
      <div data-m="flex" style="display:flex;width:100px;height:40px;overflow:hidden">${box(80, 30)}${box(80, 50)}</div>
      <div data-m="grid" style="display:grid;overflow:hidden;grid-template-columns:70px 70px;width:100px;height:40px">${box(20, 90)}</div>
      <div data-m="abs" style="position:relative;width:100px;height:40px">${box(20, 20, 'position:absolute;left:90px;top:35px')}</div>
      <div data-m='none "\\ å' style="display:none">x</div>
      <div data-m="next" style="break-before:page;width:10.5px;height:20.25px"></div>`;
    const plain = engine.renderDetailed(html);
    const { pdf, measurements } = engine.renderDetailed(html, { measureAttr: 'DATA-M' });
    assert.deepEqual(pdf, plain.pdf, 'measuring must not change the PDF');
    assert.ok(!('measurements' in plain) && !('measurements' in engine.renderDetailed(html)), 'measure is per render');
    const row = (value, page, x, y, width, height, clientWidth, clientHeight, scrollWidth, scrollHeight) =>
      ({ value, page, x, y, width, height, clientWidth, clientHeight, scrollWidth, scrollHeight });
    assert.deepEqual(measurements, [
      row('fits', 1, 20, 20, 114, 54, 110, 50, 110, 50),
      row('cut', 1, 20, 74, 110, 50, 110, 50, 110, 70),
      row('flex', 1, 20, 124, 100, 40, 100, 40, 160, 50),
      row('grid', 1, 20, 164, 100, 40, 100, 40, 140, 90),
      row('abs', 1, 20, 204, 100, 40, 100, 40, 110, 55),
      row('none "\\ å', null, 0, 0, 0, 0, 0, 0, 0, 0),
      row('next', 2, 20, 20, 10.5, 20.25, 10.5, 20.25, 10.5, 20.25),
    ]);
    // The sizes stay those of the layout, which the scale doesn't change.
    const half = engine.renderDetailed(html, { measureAttr: 'data-m', scale: 0.5 }).measurements;
    assert.deepEqual(half[1], row('cut', 1, 20, 47, 110, 50, 110, 50, 110, 70));
    // A fixed box is on the page as it is in the end, and a box moved out of a table comes before it.
    const moved = `<!DOCTYPE html><style>@page{size:600px 400px;margin:10px}@page wide{margin:30px}body{margin:0}</style>
      <div data-m="fixed" style="position:fixed;top:0;left:0;width:10px;height:10px"></div>
      <section style="page:wide"><table data-m="table"><div data-m="before">x</div><tr><td>y</td></tr></table></section>`;
    const inOrder = engine.renderDetailed(moved, { measureAttr: 'data-m' }).measurements;
    assert.deepEqual(inOrder.map((m) => m.value), ['fixed', 'before', 'table']);
    assert.deepEqual(inOrder[0], row('fixed', 1, 30, 30, 10, 10, 10, 10, 10, 10));
    // A long document is streamed, also when it is measured.
    const long = `<!DOCTYPE html><style>@page{size:600px 400px;margin:20px}body{margin:0}</style><body data-m="body">${
      Array.from({ length: 200 }, (_, i) => `<div data-m="${i}" style="height:20px;overflow:hidden">${box(9, 30)}</div>`).join('')}`;
    const streamed = engine.renderDetailed(long, { measureAttr: 'data-m' });
    assert.deepEqual(streamed.pdf, engine.renderDetailed(long).pdf);
    assert.deepEqual(streamed.measurements[0], row('body', 1, 20, 20, 560, 4000, 560, 4000, 560, 4000));
    assert.deepEqual(streamed.measurements[200], row('199', 12, 20, 40, 560, 20, 560, 20, 560, 30));
    // Around the end of a batch, where streaming starts and takes the most stack.
    for (const n of [127, 128, 129, 256, 257]) {
      for (const doc of [`<body>${'<div data-m="x">a</div>'.repeat(n)}`, `<body><table>${'<tr data-m="x"><td>a</td><td>b</td></tr>'.repeat(n)}</table>`]) {
        const { pdf: same, measurements: all } = engine.renderDetailed(doc, { measureAttr: 'data-m' });
        assert.deepEqual(same, engine.renderDetailed(doc).pdf);
        assert.ok(all.length === n && all.every((m) => m.page > 0), `${n} elements`);
      }
    }
    engine.dispose();
  });

  await test('Adversarial: layouts nested to the depth limit fit in the Wasm stack and print their text', async () => {
    const engine = await createEngine(rawWasmBytes);
    assert.ok(engine.memoryBytes < 2 * 1024 * 1024, `an engine starts at ${engine.memoryBytes} bytes`);
    const css = 'fieldset,legend,ul{margin:0;padding:0}.p::before{content:"b";float:left}.p::after{content:"a";display:inline-block}';
    const text = (html) => Buffer.from(engine.render(html, { css, compress: false })).toString('latin1');
    const styled = (style) => [`<div style="${style}">t `, '</div>', 1];
    // [opening tags, closing tags, elements]
    const kinds = [
      ...[
        'display:grid', 'display:inline-grid', 'display:flex', 'display:inline-flex', 'display:table',
        'display:inline-table', 'display:table-cell', 'display:inline-block', 'float:left', 'columns:1;column-width:9in',
      ].map(styled),
      ['<fieldset><legend>', '</legend></fieldset>', 2],
      ['<table><caption>', '</caption></table>', 2],
      ['<table><tr><td style="display:grid">', '</table>', 4],
      ['<ul><li>', '</li></ul>', 2],
      ['<div class="p">', '</div>', 1],
      ['<div style="float:footnote">', '</div>', 1],
    ];
    const abs = [
      styled('position:absolute'),
      ['<span style="position:relative">t <b style="position:absolute">', '</b></span>', 2],
    ];
    const check = (set, limit) => {
      let [open, close, elements] = ['', '', 0];
      for (let i = 0; elements + set[i % set.length][2] <= limit; i++) {
        const [o, c, n] = set[i % set.length];
        open += o;
        close = c + close;
        elements += n;
      }
      assert.ok(text(`${open}End${close}`).includes('End)'), `${set.map(([o]) => o).join(' ')} loses its text`);
    };
    for (const [i, a] of kinds.entries()) {
      check([a], 120);
      check([a, kinds[(i + 3) % kinds.length]], 120);
    }
    // Not in the mixes: an absolutely positioned child of a display:table is dropped at any depth.
    for (const a of abs) check([a], 120);
    check(kinds, 120);
    // Legends that begin where the limit is reached.
    const grids = (n, html) => '<div style="display:grid">'.repeat(n) + html + '</div>'.repeat(n);
    const legends = '<fieldset><legend>'.repeat(45) + 'End' + '</legend></fieldset>'.repeat(45);
    assert.ok(text(grids(25, legends)).includes('End)'));

    // Past the limit, a box grows with its content and does not clip it.
    const section = '<section style="display:grid;grid-template-columns:60pt 60pt;height:14pt;overflow:hidden"><div>Left</div><div>Right</div></section>';
    const clips = (pdf) => [...pdf.matchAll(/ ([\d.]+) re\nW n/g)].map((m) => Number(m[1]));
    assert.ok(clips(text(grids(2, section))).some((h) => h < 20));
    assert.ok(clips(text(grids(40, section))).every((h) => h > 100));

    // A list item past the limit keeps its number.
    assert.ok(text(grids(40, '<ol><li>North</li></ol>')).includes('(1. )'));

    // A running element that is met past the limit has its own layout in the page margin.
    const page = '<style>@page{margin:80pt;@top-center{content:element(h)}}</style>';
    const columns = 'display:grid;grid-template-columns:90pt 90pt';
    const cells = '<div>Left</div><div>Right</div>';
    for (const header of [
      `<header style="position:running(h);width:180pt"><div style="${columns}">${cells}</div></header>`,
      `<header style="position:running(h);width:180pt;${columns}">${cells}</header>`,
    ]) {
      const pdf = text(page + grids(40, `<div>${header}End</div>`));
      assert.match(pdf, /\(Left\) Tj\n[\d.]+ 0 Td\n\(Right\) Tj/, 'the header keeps its columns');
    }
    engine.dispose();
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

  await test('Adversarial: SVG patterns inside each other and inside groups fit in the Wasm stack', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const patterns = [0, 1, 2, 3].map(
        (i) => `<pattern id="p${i}" patternUnits="userSpaceOnUse" width="10" height="10"><rect width="10" height="10" fill="${i ? `url(#p${i - 1})` : 'red'}"/></pattern>`
      );
      for (const [fill, groups] of [['p3', 0], ['p3', 12], ['p0', 15]]) {
        const html = `<svg width="10" height="10">${patterns.join('')}${'<g>'.repeat(groups)}<rect width="10" height="10" fill="url(#${fill})"/>${'</g>'.repeat(groups)}</svg>`;
        const pdf = Buffer.from(engine.render(html, { compress: false })).toString('latin1');
        assert.match(pdf, /\n1 0 0 rg\n/, `${fill} in ${groups} groups paints its red tile`);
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
      0x03, 0x44, 0x82, 0x02, // compressed 4 pixels [0,1,1,0] (Clear=4, 0, 1, 1, 0, EOI=5)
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

  await test('registerImage: a render does not copy the registered picture (body, header template, same PDF as a data URI)', async () => {
    const big = buildNoisyRgbPng(1200, 1000);
    assert.ok(big.length > 3 << 20);
    const html = '<p>Logo</p><img src="bloodpdf://big" style="width:100%"><div style="height:80px;background-image:url(bloodpdf://big);background-size:cover"></div>';
    const engine = await createEngine(rawWasmBytes);
    try {
      engine.registerImage('big', big);
      const opts = { headerTemplate: '<img src="bloodpdf://big" style="height:20px">' };
      const first = engine.renderDetailed(html, opts);
      const afterFirst = engine.memoryBytes;
      const second = engine.renderDetailed(html, opts);
      const { text } = assertValidPdf(first.pdf, 'registered noisy PNG');
      assert.deepEqual(first.warnings, []);
      // The body's uses share one XObject; the header template embeds its own.
      assert.equal((text.match(/\/Subtype \/Image/g) || []).length, 2);
      assert.ok(first.pdf.length > big.length * 2, 'the picture is written whole');
      assert.equal(sha256(first.pdf), sha256(second.pdf), 'same registered image, same PDF each render');
      assert.equal(engine.memoryBytes, afterFirst, 'a second render needs no more memory');

      // The same page with the picture as a data: URI gives the same PDF.
      const uri = `data:image/png;base64,${Buffer.from(big).toString('base64')}`;
      const viaData = await createEngine(rawWasmBytes);
      try {
        const d = viaData.renderDetailed(html.replaceAll('bloodpdf://big', uri), { headerTemplate: opts.headerTemplate.replace('bloodpdf://big', uri) });
        assert.equal(sha256(d.pdf), sha256(first.pdf), 'registered and data: URI pictures give the same PDF');
      } finally {
        viaData.dispose();
      }
    } finally {
      engine.dispose();
    }
  });

  await test('registerImage: a large picture is given in parts and held once in linear memory; same PDF; trap recovery', async () => {
    // Over the 4 MiB content cache, which keeps a copy of smaller registered files as its key.
    const big = buildNoisyRgbPng(1500, 1100);
    assert.ok(big.length > 4 << 20);
    const html = '<p>Logo</p><img src="bloodpdf://big" style="width:100%">';
    const parted = await createEngine(rawWasmBytes);
    const oneSlice = await createEngine(rawWasmBytes);
    try {
      assert.equal(typeof parted._e.bloodpdf_image_begin, 'function');
      // The one-slice path, as with a module without bloodpdf_image_begin.
      oneSlice._e = { ...oneSlice._e, bloodpdf_image_begin: undefined };
      const start = parted.memoryBytes;
      assert.equal(parted.registerImage('big', big), 1);
      assert.equal(oneSlice.registerImage('big', big), 1);
      const afterRegister = parted.memoryBytes;
      assert.ok(
        afterRegister < oneSlice.memoryBytes,
        `in parts ${afterRegister} should be below one slice ${oneSlice.memoryBytes} after registering`
      );
      assert.ok(afterRegister - start < big.length * 1.5, `registering took ${afterRegister - start} for ${big.length} bytes`);

      const a = parted.renderDetailed(html);
      const b = oneSlice.renderDetailed(html);
      assertValidPdf(a.pdf, 'registered noisy PNG');
      assert.deepEqual(a.warnings, []);
      assert.equal(sha256(a.pdf), sha256(b.pdf), 'both registration paths give the same PDF');
      const uri = `data:image/png;base64,${Buffer.from(big).toString('base64')}`;
      const viaData = await createEngine(rawWasmBytes);
      try {
        assert.equal(sha256(viaData.renderDetailed(html.replace('bloodpdf://big', uri)).pdf), sha256(a.pdf));
      } finally {
        viaData.dispose();
      }

      // Registering again under the same name replaces the picture.
      assert.equal(parted.registerImage('big', big), 1);
      assert.equal(sha256(parted.renderDetailed(html).pdf), sha256(a.pdf));

      // A trap re-instantiates the engine and registers the picture again, in parts.
      const trap = () => {
        throw new WebAssembly.RuntimeError('memory access out of bounds');
      };
      parted._e = { ...parted._e, bloodpdf_render: trap, bloodpdf_render_input: trap };
      assert.throws(
        () => parted.render(html),
        (err) => err instanceof BloodPdfError && /recovered cleanly/i.test(err.message)
      );
      const recovered = parted.renderDetailed(html);
      assert.deepEqual(recovered.warnings, []);
      assert.equal(sha256(recovered.pdf), sha256(a.pdf), 'recovered engine must still have the registered image');
    } finally {
      parted.dispose();
      oneSlice.dispose();
    }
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

      assert.deepEqual(r1.warnings, []);
      assert.deepEqual(decodedRes.warnings, []);

      const url = 'https://assets.example.test/logo.png?signature=synthetic';
      assert.equal(engine.registerImage(url, pngBytes), 2);
      const background = `<div style="width:16px;height:16px;background-image:url('${url}')"></div>`;
      const img = `<img src="${url}" width="16" height="16">`;
      const registered = engine.renderDetailed(background);
      assert.deepEqual(registered.warnings, []);
      assert.ok(latin1.decode(registered.pdf).includes('/Subtype /Image'));

      const svg = `<svg width="16" height="16"><image href="${url}" width="16" height="16"/></svg>`;
      const registeredSvg = engine.renderDetailed(svg);
      assert.deepEqual(registeredSvg.warnings, []);
      assert.ok(latin1.decode(registeredSvg.pdf).includes('/Subtype /Image'));

      // A missing layer must not hide a registered image behind it.
      const layers = engine.renderDetailed(
        `<div style="width:16px;height:16px;background-image:url('missing'),url('${url}')"></div>`,
      );
      assert.deepEqual(layers.warnings, ['bg-image source unresolved: register image bytes or use a data URI']);
      assert.ok(latin1.decode(layers.pdf).includes('/Subtype /Image'));

      const rows = '<tr><td>item</td></tr>'.repeat(128);
      const table = `<body><table><tbody>${rows}<tr><td>${img}</td></tr>${rows}</tbody></table>${background}</body>`;
      const registeredTable = engine.renderDetailed(table);
      assert.deepEqual(registeredTable.warnings, []);
      assert.ok(latin1.decode(registeredTable.pdf).includes('/Subtype /Image'));
      assert.deepEqual(engine.renderDetailed(img).warnings, []);

      // clearImages() removes registered images. A repeated miss reports each kind once.
      engine.clearImages();
      const afterClear = engine.renderDetailed((background + img).repeat(2), { headerTemplate: img });
      assertValidPdf(afterClear.pdf, 'missing image sources');
      assert.ok(!latin1.decode(afterClear.pdf).includes('/Subtype /Image'), 'clearImages() must drop registered images');
      const expected = [
        'bg-image source unresolved: register image bytes or use a data URI',
        'img source unresolved: register image bytes or use a data URI',
      ];
      assert.deepEqual(afterClear.warnings.sort(), expected);
      assert.deepEqual(engine.renderDetailed(svg.repeat(2)).warnings, [
        'img source unresolved: register image bytes or use a data URI',
      ]);

      // Defer both misses until after the first 128-row streaming batch.
      const streamed = engine.renderDetailed(table);
      assert.deepEqual(streamed.warnings.sort(), expected);
      assert.deepEqual(engine.renderDetailed('<p>Clean</p>').warnings, []);
    } finally {
      engine.dispose();
    }
  });

  await test('Unsupported image formats give one warning per format across table batches, page templates and margin boxes', async () => {
    const { getPresetById } = await import(pathToFileURL(join(repoRoot, 'web', 'presets.js')).href);
    const engine = await createEngine(rawWasmBytes);
    try {
      const webp = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
      const img = `<img src="${webp}" width="9" height="9">`;
      const table = engine.renderDetailed(getPresetById('stress50').html.replaceAll('<td>', `<td>${img}`));
      assert.deepEqual(table.warnings, ['img format not supported: image/webp (use PNG or JPEG)']);
      // A border on the table body stops the streaming after the first batch.
      const restarted = engine.renderDetailed(
        `<table><tbody style="border:1px solid red">${`<tr><td>${img}</td></tr>`.repeat(200)}</tbody></table>`
      );
      assert.deepEqual(restarted.warnings, table.warnings);
      const templates = engine.renderDetailed(img, { headerTemplate: img, footerTemplate: img });
      assert.deepEqual(templates.warnings, table.warnings);
      const margins = engine.renderDetailed(
        `<style>@page{margin:20mm;@top-left{content:"a";background:url(${webp})}@top-right{content:"b";background:url(data:application/octet-stream;base64,AAAA)}}</style>x`
      );
      assert.deepEqual(margins.warnings, [
        'margin image format not supported: image/webp (use PNG or JPEG)',
        'margin image format not supported: unknown (use PNG or JPEG)',
      ]);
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

  await test('Memory budget: applying a declaration does not keep or copy large values', async () => {
    const manyVars = `p{--ink:rgb(${' '.repeat(32000)}0,0,0);${'color:var(--ink);'.repeat(512)}}`;
    const largeValue = `p{background:url(data:image/png;base64,${'A'.repeat(1 << 20)})}`;
    for (const [name, css, budgetMiB] of [['many var() declarations', manyVars, 12], ['a large plain value', largeValue, 27]]) {
      const engine = await createEngine(rawWasmBytes, { maxMemoryBytes: budgetMiB * 1024 * 1024 });
      try {
        assertValidPdf(engine.render(`<style>${css}</style><p>Example</p>`), name);
      } finally {
        engine.dispose();
      }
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
        assert.equal(badRes.warnings.length, 1);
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
      assert.ok(Math.abs(landBoxes[0][2] - 841.92) < 0.05 && Math.abs(landBoxes[0][3] - 595.92) < 0.05);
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

  await test('GH #38 & #43: Tailwind escaped CSS selectors, native WOFF 1.0, and WOFF 2.0 fontDecoder hook', async () => {
    /** Pack a real TrueType (.ttf) buffer into a spec-compliant WOFF 1.0 ("wOFF") binary. */
    function packTtfToWoff1(ttf) {
      const view = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
      const flavor = view.getUint32(0, false);
      const numTables = view.getUint16(4, false);
      const entries = [];
      let totalSfnt = 12 + numTables * 16;
      let compressedTables = 0;
      for (let i = 0; i < numTables; i++) {
        const off = 12 + i * 16;
        const tag = view.getUint32(off, false);
        const checksum = view.getUint32(off + 4, false);
        const tOff = view.getUint32(off + 8, false);
        const origLen = view.getUint32(off + 12, false);
        const raw = ttf.subarray(tOff, tOff + origLen);
        const z = new Uint8Array(deflateSync(raw));
        const stored = z.byteLength < raw.byteLength ? (compressedTables++, z) : raw;
        entries.push({ tag, checksum, origLen, stored });
        totalSfnt += (origLen + 3) & ~3;
      }
      assert.ok(compressedTables > 0, 'Expected at least one zlib-compressed table in WOFF1');
      let cur = 44 + numTables * 20;
      for (const e of entries) {
        e.woffOff = cur;
        cur += (e.stored.byteLength + 3) & ~3;
      }
      const out = new Uint8Array(cur);
      const ov = new DataView(out.buffer);
      ov.setUint32(0, 0x774f4646, false); // "wOFF"
      ov.setUint32(4, flavor, false);
      ov.setUint32(8, cur, false);
      ov.setUint16(12, numTables, false);
      ov.setUint16(14, 0, false);
      ov.setUint32(16, totalSfnt, false);
      ov.setUint16(20, 1, false);
      ov.setUint16(22, 0, false);
      for (let i = 0; i < numTables; i++) {
        const e = entries[i];
        const d = 44 + i * 20;
        ov.setUint32(d, e.tag, false);
        ov.setUint32(d + 4, e.woffOff, false);
        ov.setUint32(d + 8, e.stored.byteLength, false);
        ov.setUint32(d + 12, e.origLen, false);
        ov.setUint32(d + 16, e.checksum, false);
        out.set(e.stored, e.woffOff);
      }
      return out;
    }

    const ttfBytes = loadBundledFont('IBMPlexSans-Regular.ttf');
    const woff1Bytes = packTtfToWoff1(ttfBytes);
    const woff1B64 = Buffer.from(woff1Bytes).toString('base64');
    // Synthetic WOFF2 ("wOF2") payload for testing the SDK fontDecoder hook
    const woff2Stub = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const woff2B64 = Buffer.from(woff2Stub).toString('base64');

    const engine = await createEngine();
    try {
      // #38: Tailwind backslash-escaped selectors rendered via Wasm
      const r38 = engine.renderDetailed(
        `<style>
          .w-1\\/2 { width: 50%; background: #9bf }
          .p\\:x { background: #fb9 }
          .t-\\[2rem\\] { font-size: 2rem }
          .\\32 xl { font-weight: 700 }
        </style>
        <div class="w-1/2">half</div>
        <div class="p:x">orange</div>
        <div class="t-[2rem]">big</div>
        <div class="2xl">bold2xl</div>`,
        { compress: false }
      );
      assertValidPdf(r38.pdf, 'gh38');
      const t38 = latin1.decode(r38.pdf);
      // #9bf = (153,187,255) = 0.6 0.7333 1 rg ; #fb9 = (255,187,153) = 1 0.7333 0.6 rg
      assert.ok(t38.includes('0.6 0.733') && t38.includes('rg'), 'gh38 expected #9bf background fill for .w-1\\/2');
      assert.ok(t38.includes('1 0.733') && t38.includes('rg'), 'gh38 expected #fb9 background fill for .p\\:x');
      assert.ok(t38.includes('24 Tf'), 'gh38 expected 2rem (24pt) font-size for .t-\\[2rem\\]');
      assert.ok(t38.includes('(half) Tj') && t38.includes('(orange) Tj') && t38.includes('(big) Tj') && t38.includes('(bold2xl) Tj'));

      // #43A: Real WOFF 1.0 via registerFont()
      assert.equal(engine.registerFont({ family: 'WoffRegistered', data: woff1Bytes }), 1);
      const rWoffReg = engine.renderDetailed(
        `<p style="font-family: 'WoffRegistered'">WOFF1 registered — €₺✓ ğüşiöç</p>`,
        { compress: false }
      );
      assertValidPdf(rWoffReg.pdf, 'gh43 woff1 registerFont');
      assert.deepEqual(rWoffReg.warnings, []);
      assert.ok(latin1.decode(rWoffReg.pdf).includes('/Subtype /Type0'), 'gh43 WOFF1 registerFont must embed Type0 font');
      engine.clearFonts();

      // #43B: Real WOFF 1.0 via @font-face data:font/woff;base64,...
      const rWoffFace = engine.renderDetailed(
        `<style>
          @font-face {
            font-family: "WoffFace";
            src: url("data:font/woff;base64,${woff1B64}") format("woff");
          }
        </style>
        <p style="font-family: 'WoffFace'">WOFF1 data URI — €₺✓</p>`,
        { compress: false }
      );
      assertValidPdf(rWoffFace.pdf, 'gh43 woff1 @font-face');
      assert.deepEqual(rWoffFace.warnings, []);
      assert.ok(latin1.decode(rWoffFace.pdf).includes('/Subtype /Type0'), 'gh43 WOFF1 @font-face must embed Type0 font');

      // #43C: WOFF2 without fontDecoder produces a helpful warning (no crash, valid PDF)
      const woff2Html = `<style>
          @font-face {
            font-family: "Woff2Hook";
            src: url("data:font/woff2;base64,${woff2B64}") format("woff2");
          }
        </style>
        <p style="font-family: 'Woff2Hook'">WOFF2 text</p>`;
      const rNoHook = engine.renderDetailed(woff2Html);
      assertValidPdf(rNoHook.pdf, 'gh43 woff2 no decoder');
      assert.ok(
        rNoHook.warnings.some((w) => w.includes('WOFF2') && w.includes('fontDecoder')),
        `gh43 expected helpful WOFF2 warning, got: ${JSON.stringify(rNoHook.warnings)}`
      );

      // #43D: WOFF2 via sync fontDecoder (returns TTF bytes, also test CSS option & WOFF1 return!)
      let syncCalls = 0;
      const rSyncTtf = engine.renderDetailed(woff2Html, {
        compress: false,
        fontDecoder: (bytes, mime) => {
          syncCalls++;
          assert.equal(mime, 'font/woff2');
          assert.equal(bytes.byteLength, woff2Stub.byteLength);
          return ttfBytes;
        },
      });
      assert.equal(syncCalls, 1);
      assertValidPdf(rSyncTtf.pdf, 'gh43 woff2 sync fontDecoder -> TTF');
      assert.deepEqual(rSyncTtf.warnings, []);
      assert.ok(latin1.decode(rSyncTtf.pdf).includes('/Subtype /Type0'));

      // Sync fontDecoder returning WOFF1 bytes inside options.css (application/font-woff2)
      // Also covers Vite/webpack `;charset=utf-8;base64,` parameters and unquoted url(...) + trailing CSS tokens
      const rSyncCssWoff1 = engine.renderDetailed(`<p style="font-family: 'CssWoff2'">Via CSS</p>`, {
        css: `@font-face { font-family: "CssWoff2"; src: url(data:application/font-woff2;charset=utf-8;base64,${woff2B64}) format("woff2"); } p { color: #111; }`,
        compress: false,
        fontDecoder: (_bytes, mime) => {
          assert.equal(mime, 'application/font-woff2');
          return woff1Bytes;
        },
      });
      assertValidPdf(rSyncCssWoff1.pdf, 'gh43 woff2 sync css fontDecoder -> WOFF1');
      assert.deepEqual(rSyncCssWoff1.warnings, []);
      assert.ok(latin1.decode(rSyncCssWoff1.pdf).includes('/Subtype /Type0'));

      // Sync renderDetailed rejects an async fontDecoder with a clear BloodPdfError
      assert.throws(
        () => engine.renderDetailed(woff2Html, { fontDecoder: async () => ttfBytes }),
        (err) => err instanceof BloodPdfError && err.message.includes('renderAsync')
      );

      // #43E: WOFF2 via async fontDecoder in renderDetailedAsync / renderAsync
      let asyncCalls = 0;
      const rAsync = await engine.renderDetailedAsync(woff2Html, {
        compress: false,
        fontDecoder: async (bytes, mime) => {
          asyncCalls++;
          assert.equal(mime, 'font/woff2');
          assert.equal(bytes[0], 0x77);
          await Promise.resolve();
          return ttfBytes;
        },
      });
      assert.equal(asyncCalls, 1);
      assertValidPdf(rAsync.pdf, 'gh43 woff2 async fontDecoder');
      assert.deepEqual(rAsync.warnings, []);
      assert.ok(latin1.decode(rAsync.pdf).includes('/Subtype /Type0'));

      // #43F: registerFont with WOFF2 without decoder records a helpful WOFF2 warning (non-fatal),
      // while passing a sync fontDecoder (positional or engine-level) embeds the decoded font with 0 warnings.
      engine.registerFont({ family: 'NoDecWoff2', data: woff2Stub });
      const rNoDecReg = engine.renderDetailed(`<p style="font-family: 'NoDecWoff2'">No decoder</p>`, {
        compress: false,
      });
      assertValidPdf(rNoDecReg.pdf, 'gh43 registerFont undecoded WOFF2');
      assert.ok(
        rNoDecReg.warnings.some((w) => w.includes('WOFF2') && w.includes('fontDecoder')),
        `Expected WOFF2 fontDecoder warning from registerFont, got: ${JSON.stringify(rNoDecReg.warnings)}`
      );
      engine.clearFonts();
      assert.equal(
        engine.registerFont('PositionalWoff2', woff2Stub, {
          fontDecoder: () => ttfBytes,
        }),
        1
      );
      const rPos = engine.renderDetailed(`<p style="font-family: 'PositionalWoff2'">Positional WOFF2</p>`, {
        compress: false,
      });
      assertValidPdf(rPos.pdf, 'gh43 registerFont positional WOFF2');
      assert.deepEqual(rPos.warnings, []);
      assert.ok(latin1.decode(rPos.pdf).includes('/Subtype /Type0'));
    } finally {
      engine.dispose();
    }

    // Engine-level createEngine({ fontDecoder }) works for both registerFont and renderAsync
    const engineWithDec = await createEngine({
      fontDecoder: (bytes, mime) => {
        assert.ok(mime.includes('woff2'));
        assert.equal(bytes[0], 0x77);
        return woff1Bytes;
      },
    });
    try {
      assert.equal(engineWithDec.registerFont({ family: 'EngDecWoff2', data: woff2Stub }), 1);
      const rEng = engineWithDec.renderDetailed(`<p style="font-family: 'EngDecWoff2'">Engine decoder</p>`, {
        compress: false,
      });
      assertValidPdf(rEng.pdf, 'gh43 engine-level fontDecoder');
      assert.deepEqual(rEng.warnings, []);
      assert.ok(latin1.decode(rEng.pdf).includes('/Subtype /Type0'));
    } finally {
      engineWithDec.dispose();
    }

    // #43G: Real-world Arabic (GSUB/GPOS/RTL/Quranic tashkeel/BiDi) + Multilingual (8 scripts, 14 fonts)
    // WOFF1 & WOFF2 parity + Chromium-OTS malformed WOFF1 hardening (no Wasm trap, no OOM)
    const packTtfToWoff1WithMeta = (ttf, addMetaPriv = false) => {
      const base = packTtfToWoff1(ttf);
      if (!addMetaPriv) return base;
      const metaXml = Buffer.from('<metadata version="1.0"><uniqueid id="bloodpdf-test"/></metadata>');
      const metaZ = new Uint8Array(deflateSync(metaXml));
      const priv = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe]);
      const metaOff = base.byteLength;
      const metaPadded = (metaZ.byteLength + 3) & ~3;
      const privOff = metaOff + metaPadded;
      const total = privOff + priv.byteLength;
      const out = new Uint8Array(total);
      out.set(base, 0);
      out.set(metaZ, metaOff);
      out.set(priv, privOff);
      const ov = new DataView(out.buffer);
      ov.setUint32(8, total, false);
      ov.setUint32(24, metaOff, false);
      ov.setUint32(28, metaZ.byteLength, false);
      ov.setUint32(32, metaXml.byteLength, false);
      ov.setUint32(36, privOff, false);
      ov.setUint32(40, priv.byteLength, false);
      return out;
    };

    const arRegTtf = loadBundledFont('NotoSansArabic-Regular.ttf');
    const arBoldTtf = loadBundledFont('NotoSansArabic-Bold.ttf');
    const arRegWoff = packTtfToWoff1WithMeta(arRegTtf, true);
    const arBoldWoff = packTtfToWoff1WithMeta(arBoldTtf, true);
    const latRegTtf = loadBundledFont('IBMPlexSans-Regular.ttf');
    const latRegWoff = packTtfToWoff1WithMeta(latRegTtf, true);
    const arHtml = `<!doctype html><html dir="rtl" lang="ar"><head><style>
      body { font-family: "NotoAr", "LatFb", sans-serif; font-size: 13pt; line-height: 1.6; }
      h1 { font-weight: 700; }
    </style></head><body>
      <h1>بِسْمِ ٱللَّهِ ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ</h1>
      <p>ٱلْحَمْدُ لِلَّهِ رَبِّ ٱلْعَـٰلَمِينَ — لا لأ لإ لآ — الشَّمْسِ مُحَمَّدٌ</p>
      <p>فاتورة #2026-AR — مبلغ ١٢٬٥٠٠ ر.س (نص عربي) ﴿وَقُل رَّبِّ زِدْنِي عِلْمًا﴾</p>
      <p>می‌خواهم العــــربية — Mixed BiDi: Invoice 1234 / السلام عليكم</p>
    </body></html>`;

    const arEngine = await createEngine();
    try {
      arEngine.registerFont({ family: 'NotoAr', weight: 400, data: arRegTtf });
      arEngine.registerFont({ family: 'NotoAr', weight: 700, data: arBoldTtf });
      arEngine.registerFont({ family: 'LatFb', weight: 400, data: latRegTtf });
      const pdfArTtf = arEngine.renderDetailed(arHtml, { pageSize: 'A4' });
      assertValidPdf(pdfArTtf.pdf, 'arabic ttf baseline');
      assert.deepEqual(pdfArTtf.warnings, []);
      const arBaselineHash = sha256(pdfArTtf.pdf);

      // WOFF1 with XML metadata + private block via registerFont must be BYTE-FOR-BYTE identical to TTF!
      arEngine.clearFonts();
      arEngine.registerFont({ family: 'NotoAr', weight: 400, data: arRegWoff });
      arEngine.registerFont({ family: 'NotoAr', weight: 700, data: arBoldWoff });
      arEngine.registerFont({ family: 'LatFb', weight: 400, data: latRegWoff });
      const pdfArWoff = arEngine.renderDetailed(arHtml, { pageSize: 'A4' });
      assertValidPdf(pdfArWoff.pdf, 'arabic woff1 registerFont');
      assert.deepEqual(pdfArWoff.warnings, []);
      assert.equal(
        sha256(pdfArWoff.pdf),
        arBaselineHash,
        'Arabic WOFF1 (GSUB/GPOS/RTL/tashkeel) PDF must match TTF byte-for-byte!'
      );

      // WOFF2 async fontDecoder (returning subarray with non-zero byteOffset!) must ALSO match byte-for-byte!
      arEngine.clearFonts();
      const paddedWrap = (bytes) => {
        const big = new Uint8Array(bytes.byteLength + 16);
        big.set(bytes, 7);
        return big.subarray(7, 7 + bytes.byteLength);
      };
      const arWoff2Reg = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 1, 2, 3, 4]);
      const arWoff2Bold = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 5, 6, 7, 8]);
      const latWoff2Reg = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 9, 10, 11, 12]);
      const pdfArWoff2 = await arEngine.renderDetailedAsync(arHtml, {
        pageSize: 'A4',
        fonts: [
          { family: 'NotoAr', weight: 400, data: arWoff2Reg },
          { family: 'NotoAr', weight: 700, data: arWoff2Bold },
          { family: 'LatFb', weight: 400, data: latWoff2Reg },
        ],
        fontDecoder: async (bytes) => {
          await Promise.resolve();
          if (bytes[8] === 1) return paddedWrap(arRegWoff);
          if (bytes[8] === 5) return paddedWrap(arBoldTtf);
          return paddedWrap(latRegWoff);
        },
      });
      assertValidPdf(pdfArWoff2.pdf, 'arabic woff2 async fontDecoder');
      assert.deepEqual(pdfArWoff2.warnings, []);
      assert.equal(
        sha256(pdfArWoff2.pdf),
        arBaselineHash,
        'Arabic WOFF2 async fontDecoder PDF must match TTF byte-for-byte!'
      );

      // World-languages & all 14 bundled production fonts WOFF1 == TTF byte-for-byte parity
      // Covers 11 writing systems / 16+ languages: Turkish, German, French, Spanish, Polish, Czech,
      // Icelandic/Nordic, Vietnamese, Greek, Cyrillic (RU/UK), Arabic/Quranic/Persian (RTL),
      // Hebrew+Niqqud (RTL), Devanagari/Hindi, Thai, CJK (JA/ZH/KO), Georgian, Armenian, Math/Currency.
      const scriptCases = [
        [
          'IBMPlexSans-Regular.ttf',
          'WorldLatReg',
          '<p style="font-family:WorldLatReg">Türkçe: ğüşiöçĞÜŞİÖÇ | DE: äöüß | FR: éèêëçœæ | ES: ñ¿¡ | PL: łśćźż | CS: řěšžč | IS: þð | EL: Ελληνικά Αθήνα Ωμέγα | CYR: Привет мир Київ Ёё Її Єє | VI: Tiếng Việt ăâđêôơư | SYM: €£¥₺±×÷≠≤≥∞→</p>',
        ],
        [
          'IBMPlexSans-Bold.ttf',
          'WorldLatBold',
          '<p style="font-family:WorldLatBold;font-weight:700">İstanbul Ελληνικά Привет Tiếng Việt Français €₺</p>',
        ],
        [
          'IBMPlexSans-Italic.ttf',
          'WorldLatItal',
          '<p style="font-family:WorldLatItal;font-style:italic">İtalik Αθήνα Москва Español ñ Tiếng Việt</p>',
        ],
        [
          'IBMPlexMono-Regular.ttf',
          'WorldMonoReg',
          '<p style="font-family:WorldMonoReg">0123456789 ğüşiöç Привет Київ €₺→ []{}</p>',
        ],
        [
          'IBMPlexMono-Bold.ttf',
          'WorldMonoBold',
          '<p style="font-family:WorldMonoBold;font-weight:700">0123456789 ğüşiöç Привет Київ €₺→ []{}</p>',
        ],
        [
          'NotoSansArabic-Regular.ttf',
          'WorldArReg',
          '<p dir="rtl" style="font-family:WorldArReg,LatFb">بِسْمِ ٱللَّهِ ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ — لا لأ لإ لآ — ﴿وَقُل رَّبِّ زِدْنِي عِلْمًا﴾ می‌خواهم</p>',
        ],
        [
          'NotoSansArabic-Bold.ttf',
          'WorldArBold',
          '<p dir="rtl" style="font-family:WorldArBold,LatFb;font-weight:700">ٱلْحَمْدُ لِلَّهِ رَبِّ ٱلْعَـٰلَمِينَ — الشَّمْسِ مُحَمَّدٌ</p>',
        ],
        [
          'NotoSansHebrew-Regular.ttf',
          'WorldHebReg',
          '<p dir="rtl" style="font-family:WorldHebReg,LatFb">שָׁלוֹם עוֹלָם בְּרֵאשִׁית בָּרָא אֱלֹהִים — (בדיקה) 2026</p>',
        ],
        [
          'NotoSansHebrew-Bold.ttf',
          'WorldHebBold',
          '<p dir="rtl" style="font-family:WorldHebBold,LatFb;font-weight:700">שָׁלוֹם עוֹלָם יְרוּשָׁלַיִם — 2026</p>',
        ],
        [
          'NotoSansDevanagari-Regular.ttf',
          'WorldDev',
          '<p style="font-family:WorldDev,LatFb">नमस्ते दुनिया — हिन्दी परीक्षण देवनागरी</p>',
        ],
        [
          'NotoSansThai-Regular.ttf',
          'WorldThai',
          '<p style="font-family:WorldThai,LatFb">สวัสดีชาวโลก — ทดสอบภาษาไทย กรุงเทพมหานคร</p>',
        ],
        [
          'NotoSansCJK-Subset.ttf',
          'WorldCjk',
          '<p style="font-family:WorldCjk,LatFb">日本語 — 中文 — 한국어</p>',
        ],
        [
          'NotoSansGeorgian-Regular.ttf',
          'WorldGeo',
          '<p style="font-family:WorldGeo,LatFb">გამარჯობა მსოფლიო საქართველო</p>',
        ],
        [
          'NotoSansArmenian-Regular.ttf',
          'WorldArm',
          '<p style="font-family:WorldArm,LatFb">Բարեւ աշխարհ Հայաստան</p>',
        ],
      ];
      for (const [file, fam, htmlSnippet] of scriptCases) {
        const rawTtf = loadBundledFont(file);
        const packedWoff = packTtfToWoff1WithMeta(rawTtf, true);
        const w = file.includes('Bold') ? 700 : 400;
        const st = file.includes('Italic') ? 'italic' : 'normal';
        arEngine.clearFonts();
        arEngine.registerFont({ family: fam, weight: w, style: st, data: rawTtf });
        arEngine.registerFont({ family: 'LatFb', weight: 400, data: latRegTtf });
        const rT = arEngine.renderDetailed(htmlSnippet);
        assert.deepEqual(rT.warnings, [], `${file} TTF warnings`);
        arEngine.clearFonts();
        arEngine.registerFont({ family: fam, weight: w, style: st, data: packedWoff });
        arEngine.registerFont({ family: 'LatFb', weight: 400, data: latRegWoff });
        const rW = arEngine.renderDetailed(htmlSnippet);
        assert.deepEqual(rW.warnings, [], `${file} WOFF1 warnings`);
        assert.equal(sha256(rW.pdf), sha256(rT.pdf), `${file} WOFF1 must match TTF byte-for-byte!`);
      }

      // Unified all-world-scripts single PDF via @font-face data:font/woff;charset=utf-8;base64,...
      // AND data:font/woff2;charset=utf-8;base64,... (async fontDecoder) === raw TTF byte-for-byte!
      const worldFaces = [
        ['WLat', 'IBMPlexSans-Regular.ttf'],
        ['WAr', 'NotoSansArabic-Regular.ttf'],
        ['WHeb', 'NotoSansHebrew-Regular.ttf'],
        ['WDev', 'NotoSansDevanagari-Regular.ttf'],
        ['WThai', 'NotoSansThai-Regular.ttf'],
        ['WCjk', 'NotoSansCJK-Subset.ttf'],
        ['WGeo', 'NotoSansGeorgian-Regular.ttf'],
        ['WArm', 'NotoSansArmenian-Regular.ttf'],
      ];
      const worldBody = `
        <p style="font-family:WLat">İstanbul Ελληνικά Привет Київ Tiếng Việt €₺</p>
        <p dir="rtl" style="font-family:WAr,WLat">بِسْمِ ٱللَّهِ ٱلرَّحْمَـٰنِ ٱلرَّحِيمِ</p>
        <p dir="rtl" style="font-family:WHeb,WLat">שָׁלוֹם עוֹלָם</p>
        <p style="font-family:WDev,WLat">नमस्ते दुनिया</p>
        <p style="font-family:WThai,WLat">สวัสดีชาวโลก</p>
        <p style="font-family:WCjk,WLat">日本語 中文 한국어</p>
        <p style="font-family:WGeo,WLat">გამარჯობა მსოფლიო</p>
        <p style="font-family:WArm,WLat">Բարեւ աշխարհ</p>
      `;
      const worldTtfCss = worldFaces
        .map(
          ([fam, f]) =>
            `@font-face{font-family:"${fam}";src:url("data:font/ttf;charset=utf-8;base64,${Buffer.from(loadBundledFont(f)).toString('base64')}");}`
        )
        .join('\n');
      const worldWoff1Css = worldFaces
        .map(
          ([fam, f]) =>
            `@font-face{font-family:"${fam}";src:url("data:font/woff;charset=utf-8;base64,${Buffer.from(packTtfToWoff1WithMeta(loadBundledFont(f), true)).toString('base64')}") format("woff");}`
        )
        .join('\n');
      const woff2Map = new Map();
      const worldWoff2Css = worldFaces
        .map(([fam, f], idx) => {
          const stub = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, idx + 1, 0xaa, 0xbb, 0xcc]);
          // Alternate returning WOFF1 and raw TTF from fontDecoder!
          const decoded = idx % 2 === 0 ? packTtfToWoff1WithMeta(loadBundledFont(f), true) : loadBundledFont(f);
          woff2Map.set(idx + 1, decoded);
          return `@font-face{font-family:"${fam}";src:url("data:font/woff2;charset=utf-8;base64,${Buffer.from(stub).toString('base64')}") format("woff2");}`;
        })
        .join('\n');

      arEngine.clearFonts();
      const rWorldTtf = arEngine.renderDetailed(`<style>${worldTtfCss}</style>${worldBody}`);
      assertValidPdf(rWorldTtf.pdf, 'world-scripts @font-face TTF');
      assert.deepEqual(rWorldTtf.warnings, []);
      const rWorldWoff1 = arEngine.renderDetailed(`<style>${worldWoff1Css}</style>${worldBody}`);
      assertValidPdf(rWorldWoff1.pdf, 'world-scripts @font-face WOFF1');
      assert.deepEqual(rWorldWoff1.warnings, []);
      assert.equal(
        sha256(rWorldWoff1.pdf),
        sha256(rWorldTtf.pdf),
        'Unified all-world-scripts @font-face WOFF1 must match TTF byte-for-byte!'
      );
      const rWorldWoff2 = await arEngine.renderDetailedAsync(`<style>${worldWoff2Css}</style>${worldBody}`, {
        fontDecoder: async (bytes) => {
          await Promise.resolve();
          return paddedWrap(woff2Map.get(bytes[8]));
        },
      });
      assertValidPdf(rWorldWoff2.pdf, 'world-scripts @font-face WOFF2');
      assert.deepEqual(rWorldWoff2.warnings, []);
      assert.equal(
        sha256(rWorldWoff2.pdf),
        sha256(rWorldTtf.pdf),
        'Unified all-world-scripts @font-face WOFF2 must match TTF byte-for-byte!'
      );

      // Chromium-OTS malformed WOFF1 inputs in Wasm: must reject cleanly with warning (NO trap, NO OOM!)
      const badReserved = new Uint8Array(arRegWoff);
      badReserved[15] = 1;
      const badTrailing = new Uint8Array(arRegWoff.byteLength + 4);
      badTrailing.set(arRegWoff, 0);
      const badSfnt = new Uint8Array(arRegWoff);
      badSfnt[19] ^= 4;
      const badAlign = new Uint8Array(arRegWoff);
      badAlign[51] |= 1;
      const badDupTag = new Uint8Array(arRegWoff);
      badDupTag.set(badDupTag.subarray(44, 48), 64);
      const badTtcf = new Uint8Array(arRegWoff);
      badTtcf.set([0x74, 0x74, 0x63, 0x66], 4);
      // Real zlib-bomb inside a WOFF1 table (tiny compressed 64KB zero payload claiming origLength = 64)
      const bombTable = new Uint8Array(deflateSync(new Uint8Array(65536)));
      const bombWoff = new Uint8Array(44 + 20 + ((bombTable.byteLength + 3) & ~3));
      const bv = new DataView(bombWoff.buffer);
      bv.setUint32(0, 0x774f4646, false);
      bv.setUint32(4, 0x00010000, false);
      bv.setUint32(8, bombWoff.byteLength, false);
      bv.setUint16(12, 1, false);
      bv.setUint16(14, 0, false);
      bv.setUint32(16, 12 + 16 + 128, false); // totalSfntSize = 12 + 16 + 128
      bv.setUint32(44, 0x68656164, false); // 'head'
      bv.setUint32(48, 64, false); // offset
      bv.setUint32(52, bombTable.byteLength, false); // compLength (< 128)
      bv.setUint32(56, 128, false); // origLength = 128 (bomb expands to 65536!)
      bombWoff.set(bombTable, 64);

      for (const [label, badBytes] of [
        ['reserved', badReserved],
        ['trailing', badTrailing],
        ['totalSfntSize', badSfnt],
        ['misaligned', badAlign],
        ['dupTag', badDupTag],
        ['ttcf', badTtcf],
        ['zlibBomb', bombWoff],
      ]) {
        arEngine.clearFonts();
        arEngine.registerFont({ family: 'BadWoff', data: badBytes });
        const rBad = arEngine.renderDetailed('<p style="font-family:BadWoff">Fallback text</p>');
        assertValidPdf(rBad.pdf, `bad woff1 ${label}`);
        assert.ok(rBad.warnings.length >= 1, `Expected warning rejecting malformed WOFF1 (${label})`);
      }
    } finally {
      arEngine.dispose();
    }
  });

  await test('GH #39-#42 & #52-#55: tbody breaks, abspos inset/centering/td z-order, td flex, nested flex:1, rel inline, wrapped long table', async () => {
    const engine = await createEngine();
    try {
      // #39: break-before: page on <tbody>
      const r39 = engine.renderDetailed(
        '<table><tbody><tr><td>RowA</td></tr></tbody><tbody style="break-before:page"><tr><td>RowB</td></tr></tbody></table>',
        { compress: false }
      );
      assertValidPdf(r39.pdf, 'gh39');
      assert.equal(r39.pageCount, 2, 'gh39 expected 2 pages');

      // #40 & #53: abspos inset: 0 stretching + margin: auto centering
      const r53 = engine.renderDetailed(
        '<div style="position:relative;width:200px;height:100px"><div style="position:absolute;inset:0;background:#f00">text</div></div>' +
          '<div style="position:relative;width:200px;height:100px"><div style="position:absolute;top:0;bottom:0;margin:auto 0;height:20px;width:80px;background:#0f0">mid</div></div>',
        { compress: false }
      );
      assertValidPdf(r53.pdf, 'gh53');
      const t53 = latin1.decode(r53.pdf);
      assert.ok(/150(?:\.0+)? 75(?:\.0+)? re/.test(t53), 'gh53 inset:0 box must stretch to 150x75pt');

      // #41: abspos child inside position:relative <td> paints AFTER later <tr>
      const r41 = engine.renderDetailed(
        '<table style="width:100%;margin-top:40px">' +
          '<tr style="background:#9bf"><td>x</td><td style="position:relative;width:300px">' +
          '<div style="position:absolute;top:-10px;left:0;width:100px;height:40px;background:#fff">BADGE41</div></td></tr>' +
          '<tr style="background:#fd9"><td>NEXT41</td><td>NEXT41</td></tr></table>',
        { compress: false }
      );
      assertValidPdf(r41.pdf, 'gh41');
      const t41 = latin1.decode(r41.pdf);
      assert.ok(t41.indexOf('BADGE41') > t41.lastIndexOf('NEXT41'), 'gh41 abs badge must paint after later row');

      // #42: display: flex on <td> lays children horizontally on one line
      const r42 = engine.renderDetailed(
        '<table style="width:100%"><tr><td style="display:flex;align-items:center"><b>Title42</b><div style="margin-left:16px">Beside42</div></td></tr></table>',
        { compress: false }
      );
      assertValidPdf(r42.pdf, 'gh42');
      const t42 = latin1.decode(r42.pdf);
      assert.ok(t42.includes('Title42') && t42.includes('Beside42'), 'gh42 flex td content must render');

      // #52: 80-row table inside <figure style="display:table"> splits cleanly across pages with all 80 rows
      const rows80 = Array.from({ length: 80 }, (_, i) => `<tr><td>Row ${i + 1}</td></tr>`).join('');
      const r52 = engine.renderDetailed(
        `<h1>Before</h1><figure style="display:table"><table>${rows80}</table></figure><h1>After</h1>`,
        { compress: false }
      );
      assertValidPdf(r52.pdf, 'gh52');
      assert.equal(r52.pageCount, 2, 'gh52 expected 2 pages (Chrome parity on bare 80-row table)');
      const t52 = latin1.decode(r52.pdf);
      assert.ok(t52.includes('Row 1') && t52.includes('Row 40') && t52.includes('Row 80') && t52.includes('After'), 'gh52 all 80 rows and After must render');

      // #54 & #55: nested column flex:1 + relative inline offset
      const r54 = engine.renderDetailed(
        '<div style="display:flex;flex-direction:column;height:180px"><div style="flex:1;display:flex;flex-direction:column"><div>Top54</div><div style="margin-top:auto">Bot54</div></div></div>' +
          '<p style="margin-left:60px"><span style="position:relative;left:-25px">X</span>Label55</p>',
        { compress: false }
      );
      assertValidPdf(r54.pdf, 'gh54_55');
      const t54 = latin1.decode(r54.pdf);
      assert.ok(t54.includes('Top54') && t54.includes('Bot54') && t54.includes('Label55'), 'gh54/55 content must render');

      // Blink audit regressions: z-index:0 stacking context traps z-index:99 behind z-index:1;
      // replaced <svg> inset:0 margin:auto preserves intrinsic size; row-flex stretched col-flex flex:1
      const rBlink = engine.renderDetailed(
        '<div style="position:relative;z-index:0"><div style="position:absolute;z-index:99">Z99TRAPPED</div></div>' +
          '<div style="position:relative;z-index:1">Z1ONTOP</div>',
        { compress: false }
      );
      assertValidPdf(rBlink.pdf, 'blink z-index:0');
      const tBlink = latin1.decode(rBlink.pdf);
      assert.ok(
        tBlink.indexOf('Z1ONTOP') > tBlink.indexOf('Z99TRAPPED'),
        'z-index: 0 must form a stacking context trapping z-index: 99 behind z-index: 1'
      );
    } finally {
      engine.dispose();
    }
  });

  await test('MathML: malformed and oversized formulas warn without affecting the next render', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      for (const body of [
        '<mfrac><mn>1</mn></mfrac>',
        '<mtable><mtr></mtr></mtable>',
        '<mi>x</mi>'.repeat(512),
        '<mtext>' + 'x'.repeat(4096) + '<!--split-->y</mtext>',
        ('<mtext>' + 'x'.repeat(4096) + '</mtext>').repeat(5),
      ]) {
        const res = engine.renderDetailed('<math>' + body + '</math>');
        assertValidPdf(res.pdf, 'MathML fallback');
        assert.ok(res.warnings.some((msg) => msg.startsWith('MathML:')));
      }
      const good = engine.renderDetailed('<math><mfrac><mn>1</mn><mn>2</mn></mfrac></math>');
      assertValidPdf(good.pdf, 'MathML fraction');
      assert.deepEqual(good.warnings, []);
    } finally {
      engine.dispose();
    }
  });

  await test('ISO PDF/A-2, PDF/A-3 (Factur-X /AF attachments), and PDF/UA-1 compliance & determinism', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const fontPath = new URL('../../web/fonts/IBMPlexSans-Regular.ttf', import.meta.url);
      const ttfBytes = new Uint8Array(readFileSync(fontPath));
      engine.registerFont({ family: 'IBM Plex Sans', data: ttfBytes });

      const html =
        '<!doctype html><html lang="en-US"><head><title>Invoice 2026-001</title>' +
        '<meta name="author" content="BloodPDF QA"></head>' +
        '<body style="font-family:\'IBM Plex Sans\',sans-serif">' +
        '<h1>Invoice #2026-001</h1><p>Visit <a href="https://example.org">portal</a>.</p>' +
        '</body></html>';
      const facturX = '<?xml version="1.0" encoding="UTF-8"?><Invoice><ID>2026-001</ID></Invoice>';
      const latin1 = new TextDecoder('latin1');

      // 1. PDF/A-3a with Factur-X XML attachment
      const a3 = engine.renderDetailed(html, {
        compress: false,
        pdfStandard: 'pdfa-3a',
        creationDate: '2026-05-01T10:00:00Z',
        attachments: [
          {
            name: 'factur-x.xml',
            data: facturX,
            mimeType: 'text/xml',
            description: 'Factur-X XML Invoice',
            relationship: 'alternative',
          },
        ],
      });
      assertValidPdf(a3.pdf, 'PDF/A-3a');
      assert.deepEqual(a3.warnings, [], 'PDF/A-3a with embedded TTF must produce zero warnings');
      const a3Text = latin1.decode(a3.pdf);
      for (const marker of [
        '/GTS_PDFA1',
        '/DestOutputProfile ',
        '<pdfaid:part>3</pdfaid:part>',
        '<pdfaid:conformance>A</pdfaid:conformance>',
        '<xmp:CreateDate>2026-05-01T10:00:00Z</xmp:CreateDate>',
        '/CreationDate (D:20260501100000Z)',
        '/Group << /Type /Group /S /Transparency /CS /DeviceRGB >>',
        '/F 4 /Border [0 0 0]',
        '/Type /EmbeddedFile /Subtype /text#2Fxml',
        '/AFRelationship /Alternative',
        '/EmbeddedFiles << /Names [',
        '/AF [',
        '/StructTreeRoot ',
        '/ID [<',
      ]) {
        assert.ok(a3Text.includes(marker), `PDF/A-3a missing marker: ${marker}`);
      }

      // 2. Determinism: identical call produces byte-for-byte identical output
      const a3Again = engine.renderDetailed(html, {
        compress: false,
        pdfStandard: 'pdfa-3a',
        creationDate: '2026-05-01T10:00:00Z',
        attachments: [
          {
            name: 'factur-x.xml',
            data: facturX,
            mimeType: 'text/xml',
            description: 'Factur-X XML Invoice',
            relationship: 'alternative',
          },
        ],
      });
      assert.deepEqual(a3Again.pdf, a3.pdf, 'PDF/A-3a output must be 100% deterministic');

      // 3. Per-render attachments do NOT leak into the next render
      const plain = engine.renderDetailed(html, { compress: false });
      assertValidPdf(plain.pdf, 'Plain after PDF/A-3a');
      const plainText = latin1.decode(plain.pdf);
      assert.ok(!plainText.includes('/EmbeddedFiles'), 'Per-render attachments must not leak');
      assert.ok(!plainText.includes('/GTS_PDFA1'), 'pdfStandard must not leak across renders');

      // 4. PDF/A-2b rejects attachments with a clear warning
      const a2 = engine.renderDetailed(html, {
        compress: false,
        pdfStandard: 'pdfa-2b',
        attachments: [{ name: 'extra.xml', data: '<x/>' }],
      });
      assertValidPdf(a2.pdf, 'PDF/A-2b');
      assert.ok(
        a2.warnings.some((w) => w.includes('PDF/A-2 forbids')),
        `Expected PDF/A-2 attachment warning, got: ${JSON.stringify(a2.warnings)}`
      );
      assert.ok(!latin1.decode(a2.pdf).includes('/EmbeddedFiles'), 'PDF/A-2b must skip forbidden attachments');

      // 5. PDF/UA-1 auto-enables tagging and emits pdfuaid:part=1
      const ua = engine.renderDetailed('<p style="font-family:\'IBM Plex Sans\',sans-serif">Accessible</p>', {
        compress: false,
        pdfStandard: 'pdfua-1',
        lang: 'fr-FR',
      });
      assertValidPdf(ua.pdf, 'PDF/UA-1');
      const uaText = latin1.decode(ua.pdf);
      assert.ok(uaText.includes('<pdfuaid:part>1</pdfuaid:part>'), 'PDF/UA-1 missing pdfuaid:part');
      assert.ok(uaText.includes('/StructTreeRoot '), 'PDF/UA-1 must auto-enable tagging');
      assert.ok(uaText.includes('/Lang (fr-FR)'), 'PDF/UA-1 must respect lang option');
      assert.ok(uaText.includes('/ViewerPreferences << /DisplayDocTitle true >>'), 'PDF/UA-1 missing DisplayDocTitle');
    } finally {
      engine.dispose();
    }
  });

  await test('Staged input: the document is handed over before rendering and a large PDF is read in parts', async () => {
    // An RGB PNG of noise (~3 MB): an IDAT passthrough image, so the PDF is over 1 MiB too
    const w = 1000;
    const h = 1000;
    const stride = 1 + w * 3;
    const raw = new Uint8Array(stride * h);
    let s = 12345;
    for (let i = 0; i < raw.length; i++) {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      raw[i] = i % stride === 0 ? 0 : s >>> 24;
    }
    const ihdr = new Uint8Array(13);
    new DataView(ihdr.buffer).setUint32(0, w, false);
    new DataView(ihdr.buffer).setUint32(4, h, false);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const parts = [
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', deflateSync(raw, { level: 1 })),
      makePngChunk('IEND', new Uint8Array(0)),
    ];
    const png = Buffer.concat(parts.map((p) => Buffer.from(p)));
    const html = `<img src="data:image/png;base64,${png.toString('base64')}" style="width:100%"><p>after</p>`;

    const staged = await createEngine(rawWasmBytes);
    const legacy = await createEngine(rawWasmBytes);
    try {
      assert.equal(typeof staged._e.bloodpdf_set_input, 'function');
      assert.equal(typeof staged._e.bloodpdf_render_input, 'function');
      assert.equal(typeof staged._e.bloodpdf_copy_output_range, 'function');
      const a = staged.renderDetailed(html, { pageSize: 'A4' });
      assertValidPdf(a.pdf, 'staged render');
      assert.ok(a.pdf.length > 1 << 20, 'the PDF must be read through copy_output_range');
      // Same PDF through the one-call exports (hosts or SDKs that do not use the new ones)
      legacy._e = {
        ...legacy._e,
        bloodpdf_set_input: undefined,
        bloodpdf_render_input: undefined,
        bloodpdf_copy_output_range: undefined,
      };
      const b = legacy.renderDetailed(html, { pageSize: 'A4' });
      assert.equal(sha256(a.pdf), sha256(b.pdf), 'staged and one-call renders must give the same PDF');
      assert.ok(
        staged.memoryBytes < legacy.memoryBytes,
        `staged input must use less linear memory (${staged.memoryBytes} vs ${legacy.memoryBytes})`
      );
      // The staged document is released: the next render is the same
      const c = staged.renderDetailed(html, { pageSize: 'A4' });
      assert.equal(sha256(a.pdf), sha256(c.pdf));
    } finally {
      staged.dispose();
      legacy.dispose();
    }
  });

  await test('Print scale option (0.1..2.0) scales content inside unscaled A4 margins and resets per render (#79)', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const html = `<!doctype html>
        <style>
          @page { size: A4; margin: 10mm }
          body { margin: 0; font: 16px Helvetica }
          .bar { width: 100%; height: 20px; background: #c33 }
          .box { width: 400px; height: 40px; background: #36c }
        </style>
        <div class="bar"></div>
        <div class="box"></div>
        <p>Hello</p>`;

      const r1 = engine.renderDetailed(html, { compress: false, scale: 1.0 });
      const r09 = engine.renderDetailed(html, { compress: false, scale: 0.9 });
      const rNext = engine.renderDetailed(html, { compress: false });

      assertValidPdf(r1.pdf, 'scale 1.0');
      assertValidPdf(r09.pdf, 'scale 0.9');
      assertValidPdf(rNext.pdf, 'scale reset after 0.9');
      assert.deepEqual(rNext.pdf, r1.pdf, 'scale must reset to 1.0 after render');

      const s09 = latin1.decode(r09.pdf);
      assert.ok(s09.includes('/MediaBox [0 0 594.96 841.92]'), 'Paper MediaBox must stay unscaled A4');
      assert.ok(s09.includes('0.9 0 0 0.9 '), 'Content stream must apply 0.9 scale CTM');

      assert.throws(() => engine.renderDetailed(html, { scale: 0.05 }), RangeError);
      assert.throws(() => engine.renderDetailed(html, { scale: 2.5 }), RangeError);
      assert.throws(() => engine.renderDetailed(html, { scale: Number.NaN }), RangeError);
      assert.throws(() => engine.renderDetailed(html, { scale: /** @type {any} */ ('0.9') }), TypeError);
    } finally {
      engine.dispose();
    }
  });

  await test('Failed render cleans up per-call attachments and one-shot templates on shared handle', async () => {
    const engine = await createEngine(rawWasmBytes);
    try {
      const html = '<p>Clean JS tenant</p>';
      const baseline = engine.render(html);

      // 1. Mid-loop attachment registration error must not leak first attachment
      const origReg = engine._registerAttachmentOnHandle.bind(engine);
      let callCount = 0;
      engine._registerAttachmentOnHandle = (handle, att) => {
        callCount += 1;
        if (callCount === 2) {
          throw new BloodPdfError('simulated mid-loop failure', { code: -99 });
        }
        return origReg(handle, att);
      };
      try {
        assert.throws(() => {
          engine.render(html, {
            attachments: [
              { name: 'secret.txt', data: new TextEncoder().encode('TOP-SECRET') },
              { name: 'second.txt', data: new TextEncoder().encode('FAIL') },
            ],
          });
        }, BloodPdfError);
      } finally {
        engine._registerAttachmentOnHandle = origReg;
      }
      const afterAtt = engine.render(html);
      assert.deepEqual(afterAtt, baseline);
      assert.ok(!latin1.decode(afterAtt).includes('secret.txt'));

      // 2. Failure after setPageTemplates must reset page templates before next call
      const origExports = engine._e;
      engine._e = { ...origExports, bloodpdf_set_document_options: () => -7 };
      try {
        assert.throws(() => {
          engine.render(html, {
            headerTemplate: '<div style="font-size:9pt">LEAKED-JS-HDR</div>',
            lang: 'en-US',
          });
        }, BloodPdfError);
      } finally {
        engine._e = origExports;
      }
      assert.deepEqual(engine.render(html), baseline);

      // 3. Failure or Wasm RuntimeError inside finally cleanup recovers cleanly without leaking templates/attachments
      engine.registerAttachment({ name: 'persist.txt', data: new TextEncoder().encode('KEEP') });
      const withPersist = engine.render(html);
      const origExports2 = engine._e;
      engine._e = {
        ...origExports2,
        bloodpdf_set_scale: () => -9,
        bloodpdf_clear_attachments: () => {
          throw new WebAssembly.RuntimeError('simulated finally trap');
        },
      };
      try {
        assert.throws(() => {
          engine.render(html, {
            attachments: [{ name: 'ephem-fin.txt', data: new TextEncoder().encode('NO-LEAK') }],
            headerTemplate: '<div style="font-size:9pt">LEAK-FINALLY</div>',
            lang: 'de-DE',
            scale: 0.5,
          });
        }, BloodPdfError);
      } finally {
        // Recovery replaced this._e with a fresh instance already
      }
      const afterFinallyTrap = engine.render(html);
      assert.deepEqual(afterFinallyTrap, withPersist);
      assert.ok(!latin1.decode(afterFinallyTrap).includes('ephem-fin.txt'));
    } finally {
      engine.dispose();
    }
  });

  await test('Package exports: every target and its types are published', async () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8'));
    for (const target of Object.values(pkg.exports).flatMap((entry) => Object.values(entry))) {
      assert.ok(pkg.files.includes(target.slice(2)), `${target} is missing from "files"`);
    }
    assert.equal(pkg.exports['./bloodpdf.wasm'].types, './bloodpdf.wasm.d.ts');
  });

  await test('Bundler hygiene: sdk/js/index.mjs has no static repo-only ../../dist/bloodpdf.wasm URL literal (Turbopack/Vite)', async () => {
    const sdkSrc = readFileSync(join(repoRoot, 'sdk', 'js', 'index.mjs'), 'utf8');
    assert.ok(
      !sdkSrc.includes('../../dist/bloodpdf.wasm'),
      'index.mjs must not embed a static ../../dist/bloodpdf.wasm URL literal that breaks Turbopack/Vite'
    );
  });

  await test('test_ghsa2_woff2_data_uri_no_redos_and_valid_params', async () => {
    const ttfBytes = loadBundledFont('IBMPlexSans-Regular.ttf');
    const woff2Stub = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const woff2B64 = Buffer.from(woff2Stub).toString('base64');
    const engine = await createEngine(rawWasmBytes);
    try {
      // Warm up engine once so timing measures regex/preprocess path cleanly
      engine.renderDetailed('<p>warmup</p>');

      // (a) Adversarial ReDoS input: "data:font/woff2;".repeat(20000) without ";base64," must finish in < 50ms
      const adversarial = 'data:font/woff2;'.repeat(20000);
      const adversarialHtml = `<!-- ${adversarial} --><p>ok</p>`;
      let decCalls = 0;
      const t0 = performance.now();
      const rAdv = engine.renderDetailed(adversarialHtml, {
        fontDecoder: () => {
          decCalls++;
          return ttfBytes;
        },
      });
      const elapsedSync = performance.now() - t0;
      assert.equal(decCalls, 0);
      assertValidPdf(rAdv.pdf, 'ghsa2 woff2 ReDoS sync');
      assert.ok(elapsedSync < 50, `Expected < 50ms for adversarial WOFF2 ReDoS input (sync), took ${elapsedSync.toFixed(2)}ms`);

      const t1 = performance.now();
      const rAdvAsync = await engine.renderDetailedAsync(adversarialHtml, {
        fontDecoder: async () => {
          decCalls++;
          return ttfBytes;
        },
      });
      const elapsedAsync = performance.now() - t1;
      assert.equal(decCalls, 0);
      assertValidPdf(rAdvAsync.pdf, 'ghsa2 woff2 ReDoS async');
      assert.ok(elapsedAsync < 50, `Expected < 50ms for adversarial WOFF2 ReDoS input (async), took ${elapsedAsync.toFixed(2)}ms`);

      // (b) Valid RFC 2397 parameter (data:font/woff2;charset=utf-8;base64,...) still matches even after adversarial prefix
      // Exercises BOTH WOFF2_DATA_URI_HAS_RE and WOFF2_DATA_URI_RE on the adversarial prefix!
      const validWithPrefixHtml = `<!-- ${adversarial} --><style>@font-face { font-family: "Ghsa2Font"; src: url("data:font/woff2;charset=utf-8;base64,${woff2B64}") format("woff2"); }</style><p style="font-family: 'Ghsa2Font'">Valid</p>`;
      let syncMatchCalls = 0;
      const t2 = performance.now();
      const rValidSync = engine.renderDetailed(validWithPrefixHtml, {
        compress: false,
        fontDecoder: (bytes, mime) => {
          syncMatchCalls++;
          assert.equal(mime, 'font/woff2');
          assert.equal(bytes.byteLength, woff2Stub.byteLength);
          return ttfBytes;
        },
      });
      const elapsedValidSync = performance.now() - t2;
      assert.equal(syncMatchCalls, 1);
      assertValidPdf(rValidSync.pdf, 'ghsa2 valid charset=utf-8 sync');
      assert.ok(latin1.decode(rValidSync.pdf).includes('/Subtype /Type0'));
      assert.ok(elapsedValidSync < 50, `Expected < 50ms for valid WOFF2 after adversarial prefix (sync), took ${elapsedValidSync.toFixed(2)}ms`);

      let asyncMatchCalls = 0;
      const t3 = performance.now();
      const rValidAsync = await engine.renderDetailedAsync(validWithPrefixHtml, {
        compress: false,
        fontDecoder: async (bytes, mime) => {
          asyncMatchCalls++;
          assert.equal(mime, 'font/woff2');
          assert.equal(bytes.byteLength, woff2Stub.byteLength);
          return ttfBytes;
        },
      });
      const elapsedValidAsync = performance.now() - t3;
      assert.equal(asyncMatchCalls, 1);
      assertValidPdf(rValidAsync.pdf, 'ghsa2 valid charset=utf-8 async');
      assert.ok(latin1.decode(rValidAsync.pdf).includes('/Subtype /Type0'));
      assert.ok(elapsedValidAsync < 50, `Expected < 50ms for valid WOFF2 after adversarial prefix (async), took ${elapsedValidAsync.toFixed(2)}ms`);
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
