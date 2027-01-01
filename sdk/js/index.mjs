/**
 * bloodpdf JavaScript / TypeScript ESM SDK
 *
 * Zero-dependency wrapper around `bloodpdf.wasm` — a pure-Blood (`caps: []`,
 * zero `unsafe`), zero-import WebAssembly HTML/CSS-to-PDF rendering engine.
 *
 * Works seamlessly in Node.js 20+, modern browsers, Cloudflare Workers, Deno, and Bun.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Standard page sizes in PDF points (1 in = 72 pt, 1 mm = 72 / 25.4 pt). */
export const PAGE_SIZES = Object.freeze({
  A0: Object.freeze({ width: 2383.94, height: 3370.39 }),
  A1: Object.freeze({ width: 1683.78, height: 2383.94 }),
  A2: Object.freeze({ width: 1190.55, height: 1683.78 }),
  A3: Object.freeze({ width: 841.89, height: 1190.55 }),
  A4: Object.freeze({ width: 595.28, height: 841.89 }),
  A5: Object.freeze({ width: 419.53, height: 595.28 }),
  A6: Object.freeze({ width: 297.64, height: 419.53 }),
  Letter: Object.freeze({ width: 612.0, height: 792.0 }),
  Legal: Object.freeze({ width: 612.0, height: 1008.0 }),
  Tabloid: Object.freeze({ width: 792.0, height: 1224.0 }),
  Ledger: Object.freeze({ width: 1224.0, height: 792.0 }),
});

/**
 * Error thrown when bloodpdf fails to load Wasm, register fonts, or render a PDF.
 */
export class BloodPdfError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: number, warnings?: string[], cause?: unknown }} [details]
   */
  constructor(message, details = {}) {
    super(message, details && 'cause' in details ? { cause: details.cause } : undefined);
    this.name = 'BloodPdfError';
    this.code = details.code ?? -1;
    this.warnings = details.warnings ?? [];
    if (details && 'cause' in details && this.cause === undefined) {
      this.cause = details.cause;
    }
  }
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * Convert a CSS length string (e.g. `"15mm"`, `"0.75in"`, `"2cm"`, `"20px"`, `"42pt"`)
 * or numeric point value into PDF points (`pt`).
 * @param {number | string} value
 * @returns {number}
 */
export function parseLengthPt(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Invalid length value: ${value}`);
    }
    return value;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`Expected number or CSS length string, got ${typeof value}`);
  }
  const s = value.trim().toLowerCase();
  const m = /^(-?\d+(?:\.\d+)?)\s*(mm|cm|in|pt|px)?$/.exec(s);
  if (!m) {
    throw new TypeError(`Invalid CSS length: "${value}"`);
  }
  const n = Number(m[1]);
  const unit = m[2] || 'pt';
  switch (unit) {
    case 'pt':
      return n;
    case 'mm':
      return (n * 72.0) / 25.4;
    case 'cm':
      return (n * 72.0) / 2.54;
    case 'in':
      return n * 72.0;
    case 'px':
      return n * 0.75;
    default:
      return n;
  }
}

/**
 * Parse a margin option into `{ top, right, bottom, left }` in PDF points.
 * Returns `{ top: -1, right: -1, bottom: -1, left: -1 }` when omitted so the engine
 * uses `@page` CSS rules or its built-in default margin.
 * @param {number | string | { top?: number | string, right?: number | string, bottom?: number | string, left?: number | string } | undefined | null} margin
 * @returns {{ top: number, right: number, bottom: number, left: number }}
 */
export function parseMargin(margin) {
  if (margin === undefined || margin === null || margin === '') {
    return { top: -1, right: -1, bottom: -1, left: -1 };
  }
  if (typeof margin === 'number') {
    const v = parseLengthPt(margin);
    return { top: v, right: v, bottom: v, left: v };
  }
  if (typeof margin === 'string') {
    const parts = margin
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(parseLengthPt);
    if (parts.length === 1) {
      return { top: parts[0], right: parts[0], bottom: parts[0], left: parts[0] };
    }
    if (parts.length === 2) {
      return { top: parts[0], right: parts[1], bottom: parts[0], left: parts[1] };
    }
    if (parts.length === 3) {
      return { top: parts[0], right: parts[1], bottom: parts[2], left: parts[1] };
    }
    if (parts.length === 4) {
      return { top: parts[0], right: parts[1], bottom: parts[2], left: parts[3] };
    }
    throw new TypeError(`Invalid margin specification: "${margin}"`);
  }
  if (typeof margin === 'object') {
    return {
      top: margin.top !== undefined ? parseLengthPt(margin.top) : -1,
      right: margin.right !== undefined ? parseLengthPt(margin.right) : -1,
      bottom: margin.bottom !== undefined ? parseLengthPt(margin.bottom) : -1,
      left: margin.left !== undefined ? parseLengthPt(margin.left) : -1,
    };
  }
  throw new TypeError(`Unsupported margin option type: ${typeof margin}`);
}

/**
 * Resolve page size specification into `{ width, height }` in PDF points.
 * Returns `{ width: 0, height: 0 }` when omitted (engine default A4 / `@page` size).
 * @param {string | { width: number | string, height: number | string } | undefined | null} pageSize
 * @returns {{ width: number, height: number }}
 */
export function resolvePageSize(pageSize) {
  if (pageSize === undefined || pageSize === null || pageSize === '') {
    return { width: 0, height: 0 };
  }
  if (typeof pageSize === 'string') {
    const key = pageSize.trim().toLowerCase();
    if (key === 'a0') return { ...PAGE_SIZES.A0 };
    if (key === 'a1') return { ...PAGE_SIZES.A1 };
    if (key === 'a2') return { ...PAGE_SIZES.A2 };
    if (key === 'a3') return { ...PAGE_SIZES.A3 };
    if (key === 'a4') return { ...PAGE_SIZES.A4 };
    if (key === 'a5') return { ...PAGE_SIZES.A5 };
    if (key === 'a6') return { ...PAGE_SIZES.A6 };
    if (key === 'letter') return { ...PAGE_SIZES.Letter };
    if (key === 'legal') return { ...PAGE_SIZES.Legal };
    if (key === 'tabloid') return { ...PAGE_SIZES.Tabloid };
    if (key === 'ledger') return { ...PAGE_SIZES.Ledger };
    const parts = pageSize.trim().split(/[\s,]+/).filter(Boolean);
    if (parts.length === 2) {
      const width = parseLengthPt(parts[0]);
      const height = parseLengthPt(parts[1]);
      if (width > 0 && height > 0) {
        return { width, height };
      }
      throw new TypeError(`Invalid pageSize "${pageSize}": width and height must be positive`);
    }
    throw new TypeError(
      `Unsupported pageSize: "${pageSize}" (expected A0..A6, Letter, Legal, Tabloid, Ledger, "W,H", or { width, height })`
    );
  }
  if (typeof pageSize === 'object' && pageSize.width !== undefined && pageSize.height !== undefined) {
    return {
      width: parseLengthPt(pageSize.width),
      height: parseLengthPt(pageSize.height),
    };
  }
  throw new TypeError('Invalid pageSize option');
}

/**
 * Normalize binary font/Wasm inputs into a `Uint8Array`.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} input
 * @returns {Uint8Array}
 */
function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or ArrayBufferView');
}

/**
 * Normalize a CSS font family name to match `font_clean_family_name()` in core:
 * trim whitespace, strip one outer pair of matching `"` or `'` quotes and trim again,
 * then ASCII-lowercase. Returns `""` for missing/non-string values.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeFontFamily(raw) {
  if (typeof raw !== 'string') return '';
  let t = raw.trim();
  if (
    t.length >= 2 &&
    ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
  ) {
    t = t.slice(1, -1).trim();
  }
  return t.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/**
 * Normalize CSS font weight to numeric 100..900.
 * @param {number | string | undefined} weight
 * @returns {number}
 */
function normalizeFontWeight(weight) {
  if (weight === undefined || weight === null) return 400;
  if (typeof weight === 'number') {
    return Math.max(100, Math.min(900, Math.round(weight))) >>> 0;
  }
  const s = String(weight).trim().toLowerCase();
  if (s === 'normal' || s === 'regular') return 400;
  if (s === 'bold') return 700;
  const n = Number(s);
  if (Number.isFinite(n) && n > 0) {
    return Math.max(100, Math.min(900, Math.round(n))) >>> 0;
  }
  return 400;
}

/**
 * Normalize CSS font style (`normal` | `italic` | `oblique`) to `0` or `1`.
 * @param {string | boolean | undefined} style
 * @returns {number}
 */
function normalizeFontItalic(style) {
  if (typeof style === 'boolean') return style ? 1 : 0;
  if (typeof style === 'string') {
    const s = style.trim().toLowerCase();
    return s === 'italic' || s === 'oblique' ? 1 : 0;
  }
  return 0;
}

/**
 * Resolve italic flag from either `font.style` or backwards-compatible boolean `font.italic`.
 * @param {{ style?: string | boolean, italic?: boolean }} font
 * @returns {number}
 */
function resolveFontItalic(font) {
  if (font.style !== undefined && font.style !== null) {
    return normalizeFontItalic(font.style);
  }
  if (font.italic !== undefined && font.italic !== null) {
    return normalizeFontItalic(font.italic);
  }
  return 0;
}

/**
 * Validate and normalize an optional print scale factor (0.1 to 2.0, default 1.0).
 * @param {number | undefined | null} scale
 * @returns {number}
 */
function normalizeScale(scale) {
  if (scale === undefined || scale === null) return 1.0;
  if (typeof scale !== 'number') {
    throw new TypeError(`Invalid scale: expected number, got ${typeof scale}`);
  }
  if (!Number.isFinite(scale) || scale < 0.1 || scale > 2.0) {
    throw new RangeError(`Invalid scale: ${scale} (expected a finite number between 0.1 and 2.0)`);
  }
  return scale;
}

/**
 * Normalize a PDF standard identifier into the Wasm ABI code (0..7).
 * @param {string | undefined | null} standard
 * @returns {number}
 */
function normalizePdfStandard(standard) {
  if (standard === undefined || standard === null || standard === '') return 0;
  if (typeof standard !== 'string') {
    throw new TypeError(`Invalid pdfStandard: expected string, got ${typeof standard}`);
  }
  switch (standard.trim().toLowerCase()) {
    case 'none':
      return 0;
    case 'pdfa-2b':
    case 'pdf/a-2b':
    case 'pdfa2b':
    case '2b':
      return 1;
    case 'pdfa-2u':
    case 'pdf/a-2u':
    case 'pdfa2u':
    case '2u':
      return 2;
    case 'pdfa-2a':
    case 'pdf/a-2a':
    case 'pdfa2a':
    case '2a':
      return 3;
    case 'pdfa-3b':
    case 'pdf/a-3b':
    case 'pdfa3b':
    case '3b':
      return 4;
    case 'pdfa-3u':
    case 'pdf/a-3u':
    case 'pdfa3u':
    case '3u':
      return 5;
    case 'pdfa-3a':
    case 'pdf/a-3a':
    case 'pdfa3a':
    case '3a':
      return 6;
    case 'pdfua-1':
    case 'pdf/ua-1':
    case 'pdfua1':
    case 'ua1':
    case 'ua-1':
      return 7;
    default:
      throw new TypeError(
        `Unsupported pdfStandard: "${standard}" (expected none, pdfa-2b, pdfa-2u, pdfa-2a, pdfa-3b, pdfa-3u, pdfa-3a, or pdfua-1)`
      );
  }
}

/**
 * Normalize an Associated File `/AFRelationship` value into the Wasm ABI code (0..4).
 * @param {string | undefined | null} rel
 * @returns {number}
 */
function normalizeAfRelationship(rel) {
  if (rel === undefined || rel === null || rel === '') return 0;
  if (typeof rel !== 'string') {
    throw new TypeError(`Invalid attachment relationship: expected string, got ${typeof rel}`);
  }
  switch (rel.trim().toLowerCase()) {
    case 'data':
      return 0;
    case 'source':
      return 1;
    case 'alternative':
      return 2;
    case 'supplement':
      return 3;
    case 'unspecified':
      return 4;
    default:
      throw new TypeError(
        `Unsupported attachment relationship: "${rel}" (expected data, source, alternative, supplement, or unspecified)`
      );
  }
}

function inferAttachmentMimeType(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.xml')) return 'text/xml';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

function normalizeAttachmentDescriptor(att) {
  if (!att || typeof att !== 'object') {
    throw new TypeError('Attachment must be an object with { name, data }');
  }
  if (typeof att.name !== 'string' || att.name.trim().length === 0) {
    throw new TypeError('Attachment requires a non-empty `name` string');
  }
  const name = att.name.trim();
  const data =
    typeof att.data === 'string' ? textEncoder.encode(att.data) : toUint8Array(att.data).slice();
  const mimeType =
    typeof att.mimeType === 'string' && att.mimeType.trim().length > 0
      ? att.mimeType.trim()
      : inferAttachmentMimeType(name);
  const description = typeof att.description === 'string' ? att.description.trim() : '';
  const relationship = normalizeAfRelationship(att.relationship);
  return { name, mimeType, description, relationship, data };
}

/**
 * Import a Node.js builtin. The specifier isn't a literal, so bundlers for browsers and
 * edge runtimes don't try to resolve a module that only the Node.js branches load.
 * @param {string} name
 */
function importNodeBuiltin(name) {
  return import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ name);
}

/**
 * @param {string} reason
 * @param {unknown} cause
 */
function missingWasmError(reason, cause) {
  return new BloodPdfError(
    `Unable to load bloodpdf.wasm: ${reason}. If the SDK is bundled, keep 'bloodpdf' external, or pass the bytes, ` +
      "the URL or the WebAssembly.Module of 'bloodpdf/bloodpdf.wasm' to createEngine().",
    { cause }
  );
}

/**
 * Load `bloodpdf.wasm` from bytes, `WebAssembly.Module`, `Response`, `URL`, file path,
 * or auto-discovered local/bundled path across Node.js, Browser, Cloudflare Workers, Deno, and Bun.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | WebAssembly.Module | URL | Response | string} [source]
 * @returns {Promise<{ module: WebAssembly.Module, byteLength: number | null }>}
 */
async function loadWasmModule(source) {
  if (source instanceof WebAssembly.Module) {
    return { module: source, byteLength: null };
  }

  if (typeof Response !== 'undefined' && source instanceof Response) {
    if (!source.ok) {
      throw new BloodPdfError(`Failed to load bloodpdf.wasm Response: HTTP ${source.status}`);
    }
    const bytes = new Uint8Array(await source.arrayBuffer());
    return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
  }

  if (source instanceof Uint8Array || source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    const bytes = toUint8Array(source);
    return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
  }

  const isNode =
    typeof process !== 'undefined' &&
    Boolean(process.versions && process.versions.node);

  if (source === undefined || source === null) {
    let bundledUrl;
    try {
      bundledUrl = new URL('./bloodpdf.wasm', import.meta.url);
    } catch (cause) {
      // A CommonJS bundle has no import.meta.url.
      throw missingWasmError('the location of the SDK is unknown', cause);
    }
    // Vite can turn the file into a data: URL, which fetch() reads below.
    if (isNode && bundledUrl.protocol === 'file:') {
      const { readFile } = await importNodeBuiltin('node:fs/promises');
      const { fileURLToPath } = await importNodeBuiltin('node:url');
      let buf;
      try {
        buf = await readFile(fileURLToPath(bundledUrl));
      } catch (cause) {
        // In a checkout of the repository the build is in dist/.
        const distDir = new URL('../../dist/', bundledUrl);
        try {
          buf = await readFile(fileURLToPath(new URL('bloodpdf.wasm', distDir)));
        } catch {
          throw missingWasmError(`there is no file at ${bundledUrl}`, cause);
        }
      }
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
    }
    if (typeof fetch === 'function') {
      const resp = await fetch(bundledUrl);
      if (!resp.ok) {
        throw new BloodPdfError(`Failed to fetch ${bundledUrl}: HTTP ${resp.status}`);
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
    }
    throw new BloodPdfError(
      'Unable to auto-load bloodpdf.wasm in this runtime. Pass a WebAssembly.Module, Uint8Array, ArrayBuffer, URL, or Response to createEngine().'
    );
  }

  if (source instanceof URL) {
    if (source.protocol === 'file:' && isNode) {
      const { readFile } = await importNodeBuiltin('node:fs/promises');
      const { fileURLToPath } = await importNodeBuiltin('node:url');
      const buf = await readFile(fileURLToPath(source));
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
    }
    const resp = await fetch(source);
    if (!resp.ok) {
      throw new BloodPdfError(`Failed to fetch ${source}: HTTP ${resp.status}`);
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
  }

  if (typeof source === 'string') {
    if (/^(https?|data|blob):/i.test(source)) {
      const resp = await fetch(source);
      if (!resp.ok) {
        throw new BloodPdfError(`Failed to fetch ${source}: HTTP ${resp.status}`);
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
    }
    if (isNode) {
      const { readFile } = await importNodeBuiltin('node:fs/promises');
      const target = source.startsWith('file://')
        ? (await importNodeBuiltin('node:url')).fileURLToPath(source)
        : source;
      const buf = await readFile(target);
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
    }
    const resp = await fetch(source);
    if (!resp.ok) {
      throw new BloodPdfError(`Failed to fetch ${source}: HTTP ${resp.status}`);
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    return { module: await WebAssembly.compile(bytes), byteLength: bytes.byteLength };
  }

  throw new TypeError('Unsupported bloodpdf.wasm source type');
}

/**
 * Validate an optional `maxMemoryBytes` budget.
 * @param {number | undefined | null} value
 * @returns {number | null}
 */
function normalizeMaxMemoryBytes(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`Invalid maxMemoryBytes: expected a positive finite number, got ${value}`);
  }
  return Math.floor(value);
}

/**
 * Encode raw 8-bit RGBA pixels into an uncompressed 32-bit BGRA BMP (top-down),
 * enabling zero-dependency custom/browser AVIF or lossy WebP decoding without bloating Wasm.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} rgba
 * @returns {Uint8Array}
 */
function encodeRgbaToBmp(width, height, rgba) {
  const pixelBytes = width * height * 4;
  const totalSize = 54 + pixelBytes;
  const out = new Uint8Array(totalSize);
  const v = new DataView(out.buffer);
  out[0] = 0x42; // 'B'
  out[1] = 0x4d; // 'M'
  v.setUint32(2, totalSize, true);
  v.setUint32(10, 54, true); // pixel data offset
  v.setUint32(14, 40, true); // BITMAPINFOHEADER
  v.setInt32(18, width, true);
  v.setInt32(22, -height, true); // negative = top-down
  v.setUint16(26, 1, true); // planes
  v.setUint16(28, 32, true); // 32-bit BGRA
  v.setUint32(34, pixelBytes, true);
  let dst = 54;
  for (let i = 0; i < pixelBytes; i += 4) {
    out[dst++] = rgba[i + 2]; // B
    out[dst++] = rgba[i + 1]; // G
    out[dst++] = rgba[i]; // R
    out[dst++] = rgba[i + 3]; // A
  }
  return out;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64) {
  const clean = b64.replace(/\s+/g, '');
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(clean, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Normalize an `imageDecoder` return value (`Uint8Array` or `{ width, height, rgba }`) into
 * a `data:image/...;base64,...` URI supported natively by bloodpdf core.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | { width: number, height: number, rgba: Uint8Array | Uint8ClampedArray } | null | undefined} decoded
 * @returns {string | null}
 */
function normalizeDecodedImageToDataUri(decoded) {
  if (!decoded) return null;
  if (decoded instanceof Uint8Array || decoded instanceof ArrayBuffer || ArrayBuffer.isView(decoded)) {
    const bytes = toUint8Array(decoded);
    const mime =
      bytes[0] === 0x89 && bytes[1] === 0x50
        ? 'image/png'
        : bytes[0] === 0xff && bytes[1] === 0xd8
          ? 'image/jpeg'
          : bytes[0] === 0x47 && bytes[1] === 0x49
            ? 'image/gif'
            : 'image/bmp';
    return `data:${mime};base64,${bytesToBase64(bytes)}`;
  }
  if (
    typeof decoded === 'object' &&
    typeof decoded.width === 'number' &&
    typeof decoded.height === 'number' &&
    decoded.rgba
  ) {
    const rgba = toUint8Array(decoded.rgba);
    const bmp = encodeRgbaToBmp(decoded.width, decoded.height, rgba);
    return `data:image/bmp;base64,${bytesToBase64(bmp)}`;
  }
  return null;
}

/** Size of the scratch block an image is given to the engine through, in parts. */
const IMAGE_PART_BYTES = 1 << 16;

const EXT_IMAGE_DATA_URI_RE = /data:(image\/(?:webp|avif));base64,([A-Za-z0-9+/=\s]+)/gi;
const WOFF2_DATA_URI_HAS_RE =
  /data:(?:font\/woff2|application\/(?:x-)?font-woff2)(?:;[^;,)'"\s:]+){0,8};base64,/i;
const WOFF2_DATA_URI_RE =
  /data:(font\/woff2|application\/(?:x-)?font-woff2)(?:;[^;,)'"\s:]+){0,8};base64,([A-Za-z0-9+/=\r\n\t]+)/gi;

function isWoff2Bytes(bytes) {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x77 &&
    bytes[1] === 0x4f &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x32
  );
}

function isWoff1Bytes(bytes) {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x77 &&
    bytes[1] === 0x4f &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  );
}

function normalizeDecodedFontBytes(decoded) {
  if (!decoded) return null;
  if (decoded instanceof Uint8Array || decoded instanceof ArrayBuffer || ArrayBuffer.isView(decoded)) {
    const bytes = toUint8Array(decoded);
    return bytes.byteLength > 0 ? bytes : null;
  }
  return null;
}

function normalizeDecodedFontToDataUri(decoded) {
  const bytes = normalizeDecodedFontBytes(decoded);
  if (!bytes) return null;
  const mime = isWoff1Bytes(bytes) ? 'font/woff' : 'font/ttf';
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

function transcodeFontBytesSync(bytes, fontDecoder) {
  if (!isWoff2Bytes(bytes) || typeof fontDecoder !== 'function') return bytes;
  const decoded = fontDecoder(bytes, 'font/woff2');
  if (decoded && typeof decoded.then === 'function') {
    throw new BloodPdfError(
      'Async fontDecoder returned a Promise inside synchronous registerFont()/render(); use renderAsync() or transcode before registerFont()'
    );
  }
  return normalizeDecodedFontBytes(decoded) || bytes;
}

async function transcodeFontBytesAsync(bytes, fontDecoder) {
  if (!isWoff2Bytes(bytes) || typeof fontDecoder !== 'function') return bytes;
  const decoded = await fontDecoder(bytes, 'font/woff2');
  return normalizeDecodedFontBytes(decoded) || bytes;
}

/**
 * Synchronous preprocessing of `data:font/woff2` / `data:application/font-woff2` URIs via a sync `fontDecoder`.
 * @param {string} text
 * @param {((bytes: Uint8Array, mime: string) => any) | null | undefined} fontDecoder
 * @returns {string}
 */
function preprocessFontsSync(text, fontDecoder) {
  if (!text || typeof fontDecoder !== 'function') return text;
  if (!WOFF2_DATA_URI_HAS_RE.test(text)) return text;
  return text.replace(WOFF2_DATA_URI_RE, (full, mime, b64) => {
    const decoded = fontDecoder(base64ToBytes(b64), mime.toLowerCase());
    if (decoded && typeof decoded.then === 'function') {
      throw new BloodPdfError(
        'Async fontDecoder returned a Promise inside synchronous render(); use renderAsync() or renderDetailedAsync() instead'
      );
    }
    return normalizeDecodedFontToDataUri(decoded) || full;
  });
}

/**
 * Async preprocessing of `data:font/woff2` / `data:application/font-woff2` URIs via `fontDecoder`.
 * @param {string} text
 * @param {((bytes: Uint8Array, mime: string) => any) | null | undefined} fontDecoder
 * @returns {Promise<string>}
 */
async function preprocessFontsAsync(text, fontDecoder) {
  if (!text || typeof fontDecoder !== 'function') return text;
  if (!WOFF2_DATA_URI_HAS_RE.test(text)) return text;
  const matches = [...text.matchAll(WOFF2_DATA_URI_RE)];
  if (matches.length === 0) return text;

  let out = '';
  let lastIdx = 0;
  for (const m of matches) {
    const full = m[0];
    const mime = m[1].toLowerCase();
    const b64 = m[2];
    const start = m.index ?? 0;
    out += text.slice(lastIdx, start);

    const replacement = normalizeDecodedFontToDataUri(await fontDecoder(base64ToBytes(b64), mime));
    out += replacement || full;
    lastIdx = start + full.length;
  }
  out += text.slice(lastIdx);
  return out;
}

/** The header or footer template of a render call, or '' when it names none. */
function templateOption(options, name) {
  const value = options[name];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string of HTML`);
  return value;
}

/**
 * Synchronous preprocessing of `data:image/webp` / `data:image/avif` URIs via a sync `imageDecoder`.
 * @param {string} html
 * @param {((bytes: Uint8Array, mime: string) => any) | null | undefined} imageDecoder
 * @returns {string}
 */
function preprocessHtmlImagesSync(html, imageDecoder) {
  if (typeof imageDecoder !== 'function') return html;
  if (!/data:image\/(?:webp|avif);base64,/i.test(html)) return html;
  return html.replace(EXT_IMAGE_DATA_URI_RE, (full, mime, b64) => {
    const decoded = imageDecoder(base64ToBytes(b64), mime.toLowerCase());
    if (decoded && typeof decoded.then === 'function') {
      throw new BloodPdfError(
        'Async imageDecoder returned a Promise inside synchronous render(); use renderAsync() or renderDetailedAsync() instead'
      );
    }
    return normalizeDecodedImageToDataUri(decoded) || full;
  });
}

/**
 * Async preprocessing of `data:image/webp` / `data:image/avif` URIs using either a custom
 * `imageDecoder` or the browser's built-in `createImageBitmap` + `OffscreenCanvas` (zero deps).
 * @param {string} html
 * @param {((bytes: Uint8Array, mime: string) => any) | null | undefined} imageDecoder
 * @returns {Promise<string>}
 */
async function preprocessHtmlImagesAsync(html, imageDecoder) {
  if (!/data:image\/(?:webp|avif);base64,/i.test(html)) return html;
  const matches = [...html.matchAll(EXT_IMAGE_DATA_URI_RE)];
  if (matches.length === 0) return html;

  const canBrowserDecode =
    typeof createImageBitmap === 'function' &&
    typeof OffscreenCanvas === 'function' &&
    typeof Blob === 'function';

  if (typeof imageDecoder !== 'function' && !canBrowserDecode) {
    return html;
  }

  let out = '';
  let lastIdx = 0;
  for (const m of matches) {
    const full = m[0];
    const mime = m[1].toLowerCase();
    const b64 = m[2];
    const start = m.index ?? 0;
    out += html.slice(lastIdx, start);

    const raw = base64ToBytes(b64);
    let replacement = null;
    if (typeof imageDecoder === 'function') {
      replacement = normalizeDecodedImageToDataUri(await imageDecoder(raw, mime));
    } else if (canBrowserDecode) {
      const bitmap = await createImageBitmap(new Blob([raw], { type: mime }));
      try {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          const imgData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
          replacement = normalizeDecodedImageToDataUri({
            width: bitmap.width,
            height: bitmap.height,
            rgba: imgData.data,
          });
        }
      } finally {
        if (typeof bitmap.close === 'function') bitmap.close();
      }
    }

    out += replacement || full;
    lastIdx = start + full.length;
  }
  out += html.slice(lastIdx);
  return out;
}

/**
 * Pure-Blood HTML/CSS-to-PDF rendering engine backed by a zero-import Wasm instance.
 */
export class BloodPdfEngine {
  /**
   * @param {WebAssembly.Instance} instance
   * @param {WebAssembly.Module} module
   * @param {number | null} wasmBytesLength
   * @param {{ maxMemoryBytes?: number | null, imageDecoder?: ((bytes: Uint8Array, mime: string) => any) | null, fontDecoder?: ((bytes: Uint8Array, mime: string) => any) | null }} [config]
   */
  constructor(instance, module, wasmBytesLength, config = {}) {
    this._instance = instance;
    this._module = module;
    this._e = instance.exports;
    this._wasmBytesLength = wasmBytesLength;
    this._maxMemoryBytes = normalizeMaxMemoryBytes(config.maxMemoryBytes);
    this._imageDecoder = typeof config.imageDecoder === 'function' ? config.imageDecoder : null;
    this._fontDecoder = typeof config.fontDecoder === 'function' ? config.fontDecoder : null;
    this._disposed = false;
    /** @type {Array<{ family: string, weight: number, style: 'normal' | 'italic', data: Uint8Array }>} */
    this._registeredFonts = [];
    /** @type {Array<{ name: string, data: Uint8Array }>} */
    this._registeredImages = [];
    /** @type {Array<{ name: string, mimeType: string, description: string, relationship: number, data: Uint8Array }>} */
    this._registeredAttachments = [];

    this._handle = this._e.bloodpdf_create();
    if (this._handle === 0n) {
      throw new BloodPdfError('bloodpdf_create() failed to allocate engine handle');
    }
  }

  /**
   * Re-instantiate a clean Wasm instance from the cached `WebAssembly.Module` and restore
   * all persistently registered fonts and named images.
   * @param {string} errorMessage
   * @param {unknown} [cause]
   * @returns {never}
   */
  _reinstantiateAndThrow(errorMessage, cause) {
    this._instance = null;
    this._e = null;
    this._handle = 0n;

    let freshInstance;
    try {
      freshInstance = new WebAssembly.Instance(this._module, {});
      if (typeof freshInstance.exports.__wasm_call_ctors === 'function') {
        freshInstance.exports.__wasm_call_ctors();
      }
    } catch {
      this._disposed = true;
      throw new BloodPdfError(`${errorMessage}; failed to re-instantiate engine`, {
        cause,
      });
    }

    this._instance = freshInstance;
    this._e = freshInstance.exports;
    this._handle = this._e.bloodpdf_create();
    if (this._handle === 0n) {
      this._disposed = true;
      throw new BloodPdfError(`${errorMessage}; failed to allocate recovered engine handle`, {
        cause,
      });
    }

    try {
      for (const cached of this._registeredFonts) {
        this._registerFontOnHandle(this._handle, cached);
      }
      for (const img of this._registeredImages) {
        this._registerImageOnHandle(this._handle, img.name, img.data);
      }
      for (const att of this._registeredAttachments) {
        this._registerAttachmentOnHandle(this._handle, att);
      }
    } catch {
      // Keep the freshly allocated handle usable even if a cached asset could not be restored.
    }

    throw new BloodPdfError(errorMessage, cause !== undefined ? { cause } : {});
  }

  /**
   * Discard a poisoned Wasm instance after a `WebAssembly.RuntimeError`, transparently
   * re-instantiate a clean instance, restore cached fonts & images, and throw `BloodPdfError`.
   * @param {WebAssembly.RuntimeError} trapErr
   * @returns {never}
   */
  _recoverFromTrap(trapErr) {
    this._reinstantiateAndThrow('Wasm runtime trap; engine recovered cleanly', trapErr);
  }

  /**
   * Enforce an active `maxMemoryBytes` limit on Wasm linear memory.
   * If exceeded, discards the oversized Wasm instance, restores a clean instance, and throws `BloodPdfError`.
   * @param {number | null} limitBytes
   */
  _checkMemoryLimit(limitBytes) {
    if (limitBytes === null || limitBytes <= 0) return;
    const current = this._e.memory.buffer.byteLength;
    if (current > limitBytes) {
      this._reinstantiateAndThrow(
        `Wasm memory budget exceeded (${current} bytes > maxMemoryBytes ${limitBytes} bytes); engine recovered cleanly`
      );
    }
  }

  /**
   * Current Wasm linear memory byte size.
   * @returns {number}
   */
  get memoryBytes() {
    this._ensureActive();
    return this._e.memory.buffer.byteLength;
  }

  /**
   * ABI version reported by `bloodpdf_abi_version()`.
   * @returns {number}
   */
  get abiVersion() {
    return Number(this._e.bloodpdf_abi_version()) >>> 0;
  }

  /**
   * Host imports required by the compiled Wasm module (always empty `[]`).
   * @returns {WebAssembly.ModuleImportDescriptor[]}
   */
  get imports() {
    return WebAssembly.Module.imports(this._module);
  }

  /**
   * Raw byte size of the loaded `bloodpdf.wasm` binary (or `null` if passed as a precompiled `WebAssembly.Module`).
   * @returns {number | null}
   */
  get wasmBytesLength() {
    return this._wasmBytesLength;
  }

  _ensureActive() {
    if (this._disposed || this._handle === 0n) {
      throw new BloodPdfError('BloodPdfEngine has already been disposed');
    }
  }

  /**
   * Allocate and copy a `Uint8Array` into Wasm linear memory.
   * Returns `{ ptr: 0, len: 0 }` for empty slices (never calls `blood_alloc(0)`).
   * @param {Uint8Array} bytes
   * @returns {{ ptr: number, len: number }}
   */
  _writeBytes(bytes) {
    const len = bytes.byteLength >>> 0;
    if (len === 0) {
      return { ptr: 0, len: 0 };
    }
    const ptr = this._e.blood_alloc(len, 16) >>> 0;
    if (ptr === 0) {
      throw new BloodPdfError(`Wasm blood_alloc(${len}) failed`);
    }
    new Uint8Array(this._e.memory.buffer, ptr, len).set(bytes);
    return { ptr, len };
  }

  /**
   * Free a slice allocated via `_writeBytes` or `_writeString`.
   * @param {{ ptr: number, len: number, allocLen?: number }} slice
   */
  _freeSlice(slice) {
    const freeLen = slice.allocLen ?? slice.len;
    if (slice.ptr !== 0 && freeLen > 0) {
      this._e.blood_free(slice.ptr, freeLen);
    }
  }

  /**
   * Encode a JS string directly into Wasm linear memory using `TextEncoder.encodeInto`
   * to avoid intermediate JS `Uint8Array` allocation and double-copying on large HTML/CSS.
   * Returns `{ ptr: 0, len: 0, allocLen: 0 }` for empty strings.
   * @param {string} str
   * @returns {{ ptr: number, len: number, allocLen: number }}
   */
  _writeString(str) {
    const strLen = str.length;
    if (strLen === 0) {
      return { ptr: 0, len: 0, allocLen: 0 };
    }
    const ptr = this._e.blood_alloc(strLen, 16) >>> 0;
    if (ptr === 0) {
      throw new BloodPdfError(`Wasm blood_alloc(${strLen}) failed`);
    }
    const { read, written } = textEncoder.encodeInto(
      str,
      new Uint8Array(this._e.memory.buffer, ptr, strLen)
    );
    if (read === strLen) {
      return { ptr, len: written, allocLen: strLen };
    }
    const tail = textEncoder.encode(str.slice(read));
    const totalLen = (written + tail.byteLength) >>> 0;
    const fullPtr = this._e.blood_alloc(totalLen, 16) >>> 0;
    if (fullPtr === 0) {
      this._e.blood_free(ptr, strLen);
      throw new BloodPdfError(`Wasm blood_alloc(${totalLen}) failed`);
    }
    const mem = new Uint8Array(this._e.memory.buffer);
    if (written > 0) {
      mem.copyWithin(fullPtr, ptr, ptr + written);
    }
    mem.set(tail, fullPtr + written);
    this._e.blood_free(ptr, strLen);
    return { ptr: fullPtr, len: totalLen, allocLen: totalLen };
  }

  /**
   * Normalize and validate a font registration descriptor.
   * @param {{ family: string, weight?: number | string, style?: string | boolean, italic?: boolean, data: Uint8Array | ArrayBuffer | ArrayBufferView, fontDecoder?: ((bytes: Uint8Array, mime: string) => any) | null }} font
   * @param {((bytes: Uint8Array, mime: string) => any) | null} [fallbackDecoder]
   * @returns {{ family: string, weight: number, style: 'normal' | 'italic', data: Uint8Array }}
   */
  _normalizeFontDescriptor(font, fallbackDecoder = null) {
    if (!font || typeof font.family !== 'string' || font.family.trim().length === 0) {
      throw new TypeError('Font registration requires a non-empty `family` string');
    }
    let dataBytes = toUint8Array(font.data);
    if (dataBytes.byteLength === 0) {
      throw new BloodPdfError(`Font "${font.family}" has empty TTF data`);
    }
    const decoder =
      typeof font.fontDecoder === 'function' ? font.fontDecoder : fallbackDecoder;
    dataBytes = transcodeFontBytesSync(dataBytes, decoder);
    const weight = normalizeFontWeight(font.weight);
    const italic = resolveFontItalic(font);
    return {
      family: font.family.trim(),
      weight,
      style: italic ? 'italic' : 'normal',
      data: dataBytes.slice(),
    };
  }

  /**
   * @param {bigint} handle
   * @returns {Array<{ value: string, page: number | null, x: number, y: number, width: number, height: number, clientWidth: number, clientHeight: number, scrollWidth: number, scrollHeight: number }>}
   */
  _readMeasurements(handle) {
    const len = Number(this._e.bloodpdf_measurements_len(handle)) >>> 0;
    if (len === 0) return [];
    const ptr = this._e.blood_alloc(len, 16) >>> 0;
    if (ptr === 0) throw new BloodPdfError(`Wasm blood_alloc(${len}) failed for measurements`);
    let copyTrapped = false;
    try {
      const n = Number(this._e.bloodpdf_copy_measurements(handle, ptr, len));
      if (n < 0) throw new BloodPdfError(`bloodpdf_copy_measurements failed (${n})`, { code: n });
      return JSON.parse(textDecoder.decode(new Uint8Array(this._e.memory.buffer, ptr, n)));
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        copyTrapped = true;
      }
      throw err;
    } finally {
      if (!copyTrapped) {
        this._e.blood_free(ptr, len);
      }
    }
  }

  /**
   * Register a custom TrueType (`.ttf`) or WOFF 1.0 (`.woff`) font on a specific engine handle.
   * @param {bigint} handle
   * @param {{ family: string, weight?: number | string, style?: string | boolean, italic?: boolean, data: Uint8Array | ArrayBuffer | ArrayBufferView, fontDecoder?: ((bytes: Uint8Array, mime: string) => any) | null }} font
   * @param {((bytes: Uint8Array, mime: string) => any) | null} [fallbackDecoder]
   * @returns {number}
   */
  _registerFontOnHandle(handle, font, fallbackDecoder = null) {
    if (!font || typeof font.family !== 'string' || font.family.trim().length === 0) {
      throw new TypeError('Font registration requires a non-empty `family` string');
    }
    const familyBytes = textEncoder.encode(font.family.trim());
    let dataBytes = toUint8Array(font.data);
    if (dataBytes.byteLength === 0) {
      throw new BloodPdfError(`Font "${font.family}" has empty TTF data`);
    }
    const decoder =
      typeof font.fontDecoder === 'function' ? font.fontDecoder : fallbackDecoder;
    dataBytes = transcodeFontBytesSync(dataBytes, decoder);
    const weight = normalizeFontWeight(font.weight);
    const italic = resolveFontItalic(font);

    let famSlice = { ptr: 0, len: 0, allocLen: 0 };
    let dataSlice = { ptr: 0, len: 0, allocLen: 0 };
    let trapped = false;
    try {
      famSlice = this._writeBytes(familyBytes);
      dataSlice = this._writeBytes(dataBytes);
      const rc = Number(
        this._e.bloodpdf_register_font(
          handle,
          famSlice.ptr,
          famSlice.len,
          weight,
          italic,
          dataSlice.ptr,
          dataSlice.len
        )
      );
      if (rc < 0) {
        const msg = this._readError(handle);
        throw new BloodPdfError(msg || `bloodpdf_register_font failed (${rc})`, { code: rc });
      }
      return rc;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        trapped = true;
      }
      throw err;
    } finally {
      if (!trapped) {
        this._freeSlice(dataSlice);
        this._freeSlice(famSlice);
      }
    }
  }

  /**
   * Read the last UTF-8 error message from a handle.
   * @param {bigint} handle
   * @returns {string}
   */
  _readError(handle) {
    const len = Number(this._e.bloodpdf_error_len(handle)) >>> 0;
    if (len === 0) return '';
    const ptr = this._e.blood_alloc(len, 16) >>> 0;
    if (ptr === 0) return '';
    try {
      const n = Number(this._e.bloodpdf_copy_error(handle, ptr, len));
      if (n <= 0) return '';
      return textDecoder.decode(new Uint8Array(this._e.memory.buffer, ptr, n));
    } finally {
      this._e.blood_free(ptr, len);
    }
  }

  /**
   * Read newline-delimited warnings from a handle.
   * @param {bigint} handle
   * @returns {string[]}
   */
  _readWarnings(handle) {
    const len = Number(this._e.bloodpdf_warnings_len(handle)) >>> 0;
    if (len === 0) return [];
    const ptr = this._e.blood_alloc(len, 16) >>> 0;
    if (ptr === 0) return [];
    try {
      const n = Number(this._e.bloodpdf_copy_warnings(handle, ptr, len));
      if (n <= 0) return [];
      const text = textDecoder.decode(new Uint8Array(this._e.memory.buffer, ptr, n));
      return text.split('\n').filter((line) => line.length > 0);
    } finally {
      this._e.blood_free(ptr, len);
    }
  }

  /**
   * Register a custom TrueType (`.ttf`), WOFF 1.0 (`.woff`), or (with `fontDecoder`) WOFF 2.0 font
   * persistently on this engine instance.
   * Registered fonts are reused across subsequent `render()` calls with zero re-copy overhead.
   * Accepts either `registerFont({ family, weight?, style?, italic?, data, fontDecoder? }, opts?)`
   * or `registerFont(family, data, opts?)`.
   * @param {string | { family: string, weight?: number | string, style?: string | boolean, italic?: boolean, data: Uint8Array | ArrayBuffer | ArrayBufferView, fontDecoder?: ((bytes: Uint8Array, mime: string) => any) | null }} fontOrFamily
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView | { fontDecoder?: ((bytes: Uint8Array, mime: string) => any) | null }} [dataOrOpts]
   * @param {{ weight?: number | string, style?: string | boolean, italic?: boolean, fontDecoder?: ((bytes: Uint8Array, mime: string) => any) | null }} [maybeOpts]
   * @returns {number} Total registered fonts on this engine
   */
  registerFont(fontOrFamily, dataOrOpts, maybeOpts) {
    this._ensureActive();
    let fontObj;
    let optsDecoder = null;
    if (typeof fontOrFamily === 'string') {
      const o = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
      fontObj = { ...o, family: fontOrFamily, data: dataOrOpts };
      if (typeof o.fontDecoder === 'function') optsDecoder = o.fontDecoder;
    } else {
      fontObj = fontOrFamily;
      if (dataOrOpts && typeof dataOrOpts === 'object' && typeof dataOrOpts.fontDecoder === 'function') {
        optsDecoder = dataOrOpts.fontDecoder;
      }
    }
    const activeFontDecoder = optsDecoder || this._fontDecoder;
    const descriptor = this._normalizeFontDescriptor(fontObj, activeFontDecoder);
    try {
      const rc = this._registerFontOnHandle(this._handle, descriptor);
      this._registeredFonts.push(descriptor);
      return rc;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this._recoverFromTrap(err);
      }
      throw err;
    }
  }

  /**
   * Remove all persistently registered custom fonts from this engine instance.
   */
  clearFonts() {
    this._ensureActive();
    try {
      const rc = Number(this._e.bloodpdf_clear_fonts(this._handle));
      if (rc < 0) {
        throw new BloodPdfError(`bloodpdf_clear_fonts failed (${rc})`, { code: rc });
      }
      this._registeredFonts = [];
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this._registeredFonts = [];
        this._recoverFromTrap(err);
      }
      throw err;
    }
  }

  /**
   * Register a named image (PNG, JPEG, BMP, GIF) on a specific engine handle.
   * @param {bigint} handle
   * @param {string} name
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView} data
   * @returns {number}
   */
  _registerImageOnHandle(handle, name, data) {
    if (typeof this._e.bloodpdf_register_image !== 'function') {
      throw new BloodPdfError('Loaded bloodpdf.wasm does not export bloodpdf_register_image');
    }
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new TypeError('Image registration requires a non-empty `name` string');
    }
    const dataBytes = toUint8Array(data);
    if (dataBytes.byteLength === 0) {
      throw new BloodPdfError(`Image "${name}" has empty data`);
    }
    const nameBytes = textEncoder.encode(name.trim());
    // Given in parts, the engine reserves the image's size and keeps those bytes: linear memory
    // holds the picture once, not this copy and the engine's at the same time.
    const parted =
      typeof this._e.bloodpdf_image_begin === 'function' &&
      typeof this._e.bloodpdf_image_append === 'function' &&
      typeof this._e.bloodpdf_image_register === 'function';
    let nameSlice = { ptr: 0, len: 0, allocLen: 0 };
    let dataSlice = { ptr: 0, len: 0, allocLen: 0 };
    let trapped = false;
    try {
      nameSlice = this._writeBytes(nameBytes);
      let rc;
      if (parted) {
        this._writeImageParts(handle, dataBytes);
        rc = Number(this._e.bloodpdf_image_register(handle, nameSlice.ptr, nameSlice.len));
      } else {
        dataSlice = this._writeBytes(dataBytes);
        rc = Number(
          this._e.bloodpdf_register_image(
            handle,
            nameSlice.ptr,
            nameSlice.len,
            dataSlice.ptr,
            dataSlice.len
          )
        );
      }
      if (rc < 0) {
        const msg = this._readError(handle);
        throw new BloodPdfError(msg || `bloodpdf_register_image failed (${rc})`, { code: rc });
      }
      return rc;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        trapped = true;
      }
      throw err;
    } finally {
      if (!trapped) {
        this._freeSlice(dataSlice);
        this._freeSlice(nameSlice);
      }
    }
  }

  /**
   * Give the engine an image's bytes in parts (`bloodpdf_image_begin` / `bloodpdf_image_append`)
   * through one small scratch block of linear memory.
   * @param {bigint} handle
   * @param {Uint8Array} bytes
   */
  _writeImageParts(handle, bytes) {
    const total = bytes.byteLength >>> 0;
    const beginRc = Number(this._e.bloodpdf_image_begin(handle, total));
    if (beginRc < 0) {
      throw new BloodPdfError(`bloodpdf_image_begin failed (${beginRc})`, { code: beginRc });
    }
    const scratchLen = Math.min(IMAGE_PART_BYTES, Math.max(16, total));
    const ptr = this._e.blood_alloc(scratchLen, 16) >>> 0;
    if (ptr === 0) {
      throw new BloodPdfError(`Wasm blood_alloc(${scratchLen}) failed`);
    }
    let trapped = false;
    try {
      for (let off = 0; off < total; off += scratchLen) {
        const n = Math.min(scratchLen, total - off);
        new Uint8Array(this._e.memory.buffer, ptr, n).set(bytes.subarray(off, off + n));
        const rc = Number(this._e.bloodpdf_image_append(handle, ptr, n));
        if (rc < 0) {
          throw new BloodPdfError(`bloodpdf_image_append failed (${rc})`, { code: rc });
        }
      }
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        trapped = true;
      }
      throw err;
    } finally {
      if (!trapped) {
        this._e.blood_free(ptr, scratchLen);
      }
    }
  }

  /**
   * Register a named image (PNG, JPEG, BMP, GIF) persistently on this engine instance.
   * Pre-decodes & caches its PDF XObject stream once for ~0 ms reuse across renders.
   * Reference in HTML via `<img src="name">` or `<img src="bloodpdf://name">`.
   * @param {string} name
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView} data
   * @returns {number} Total registered named images on this engine
   */
  registerImage(name, data) {
    this._ensureActive();
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new TypeError('Image registration requires a non-empty `name` string');
    }
    const trimmed = name.trim();
    const copy = toUint8Array(data).slice();
    try {
      const rc = this._registerImageOnHandle(this._handle, trimmed, copy);
      this._checkMemoryLimit(this._maxMemoryBytes);
      const existingIdx = this._registeredImages.findIndex((item) => item.name === trimmed);
      if (existingIdx >= 0) {
        this._registeredImages[existingIdx] = { name: trimmed, data: copy };
      } else {
        this._registeredImages.push({ name: trimmed, data: copy });
      }
      return rc;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this._recoverFromTrap(err);
      }
      throw err;
    }
  }

  /**
   * Remove registered image names. Reset the engine to release the bounded image cache.
   */
  clearImages() {
    this._ensureActive();
    if (typeof this._e.bloodpdf_clear_images !== 'function') {
      this._registeredImages = [];
      return;
    }
    try {
      const rc = Number(this._e.bloodpdf_clear_images(this._handle));
      if (rc < 0) {
        throw new BloodPdfError(`bloodpdf_clear_images failed (${rc})`, { code: rc });
      }
      this._registeredImages = [];
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this._registeredImages = [];
        this._recoverFromTrap(err);
      }
      throw err;
    }
  }

  /**
   * Register an embedded file attachment on a specific engine handle.
   * @param {bigint} handle
   * @param {{ name: string, mimeType: string, description: string, relationship: number, data: Uint8Array }} att
   * @returns {number}
   */
  _registerAttachmentOnHandle(handle, att) {
    if (typeof this._e.bloodpdf_register_attachment !== 'function') {
      throw new BloodPdfError('Loaded bloodpdf.wasm does not export bloodpdf_register_attachment');
    }
    let nameSlice = { ptr: 0, len: 0, allocLen: 0 };
    let mimeSlice = { ptr: 0, len: 0, allocLen: 0 };
    let descSlice = { ptr: 0, len: 0, allocLen: 0 };
    let dataSlice = { ptr: 0, len: 0, allocLen: 0 };
    let trapped = false;
    try {
      nameSlice = this._writeBytes(textEncoder.encode(att.name));
      mimeSlice = this._writeBytes(textEncoder.encode(att.mimeType));
      descSlice = this._writeBytes(textEncoder.encode(att.description));
      dataSlice = this._writeBytes(att.data);
      const rc = Number(
        this._e.bloodpdf_register_attachment(
          handle,
          nameSlice.ptr,
          nameSlice.len,
          mimeSlice.ptr,
          mimeSlice.len,
          descSlice.ptr,
          descSlice.len,
          att.relationship,
          dataSlice.ptr,
          dataSlice.len
        )
      );
      if (rc < 0) {
        const msg = this._readError(handle);
        throw new BloodPdfError(msg || `bloodpdf_register_attachment failed (${rc})`, { code: rc });
      }
      return rc;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        trapped = true;
      }
      throw err;
    } finally {
      if (!trapped) {
        this._freeSlice(dataSlice);
        this._freeSlice(descSlice);
        this._freeSlice(mimeSlice);
        this._freeSlice(nameSlice);
      }
    }
  }

  /**
   * Register an embedded file attachment (`/EmbeddedFiles` + `/AF`) persistently on this engine.
   * @param {{ name: string, data: Uint8Array | ArrayBuffer | ArrayBufferView | string, mimeType?: string, description?: string, relationship?: string }} attachment
   * @returns {number} Total registered attachments on this engine
   */
  registerAttachment(attachment) {
    this._ensureActive();
    const desc = normalizeAttachmentDescriptor(attachment);
    try {
      const rc = this._registerAttachmentOnHandle(this._handle, desc);
      this._checkMemoryLimit(this._maxMemoryBytes);
      this._registeredAttachments.push(desc);
      return rc;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this._recoverFromTrap(err);
      }
      throw err;
    }
  }

  /**
   * Remove all persistently registered embedded file attachments from this engine.
   */
  clearAttachments() {
    this._ensureActive();
    if (typeof this._e.bloodpdf_clear_attachments !== 'function') {
      this._registeredAttachments = [];
      return;
    }
    try {
      const rc = Number(this._e.bloodpdf_clear_attachments(this._handle));
      if (rc < 0) {
        throw new BloodPdfError(`bloodpdf_clear_attachments failed (${rc})`, { code: rc });
      }
      this._registeredAttachments = [];
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this._registeredAttachments = [];
        this._recoverFromTrap(err);
      }
      throw err;
    }
  }

  /**
   * Reset this engine instance (clears registered fonts, images, attachments, cached output, and diagnostics).
   */
  reset() {
    this._ensureActive();
    try {
      const rc = Number(this._e.bloodpdf_reset(this._handle));
      if (rc < 0) {
        throw new BloodPdfError(`bloodpdf_reset failed (${rc})`, { code: rc });
      }
      this._registeredFonts = [];
      this._registeredImages = [];
      this._registeredAttachments = [];
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this._registeredFonts = [];
        this._registeredImages = [];
        this._registeredAttachments = [];
        this._recoverFromTrap(err);
      }
      throw err;
    }
  }

  /**
   * Render an HTML document to a deterministic PDF 1.7 binary with detailed metrics.
   * @param {string} html
   * @param {{
   *   css?: string | string[],
   *   fonts?: Array<{ family: string, weight?: number | string, style?: string | boolean, italic?: boolean, data: Uint8Array | ArrayBuffer | ArrayBufferView }>,
   *   pageSize?: 'A4' | 'Letter' | 'Legal' | 'A3' | 'A5' | { width: number | string, height: number | string },
   *   landscape?: boolean,
   *   compress?: boolean,
   *   tagged?: boolean,
   *   margin?: number | string | { top?: number | string, right?: number | string, bottom?: number | string, left?: number | string },
   *   headerTemplate?: string,
   *   footerTemplate?: string,
   *   measureAttr?: string,
   * }} [options]
   * @returns {{ pdf: Uint8Array, pageCount: number, renderMs: number, bytes: number, warnings: string[], measurements?: ReturnType<BloodPdfEngine['_readMeasurements']> }}
   */
  renderDetailed(html, options = {}) {
    this._ensureActive();
    if (typeof html !== 'string') {
      throw new TypeError('html must be a string');
    }

    const t0 = nowMs();
    const limitBytes =
      options.maxMemoryBytes !== undefined
        ? normalizeMaxMemoryBytes(options.maxMemoryBytes)
        : this._maxMemoryBytes;
    const activeDecoder =
      options.imageDecoder !== undefined ? options.imageDecoder : this._imageDecoder;
    const activeFontDecoder =
      options.fontDecoder !== undefined ? options.fontDecoder : this._fontDecoder;
    const preparedHtml = preprocessFontsSync(
      preprocessHtmlImagesSync(html, activeDecoder),
      activeFontDecoder
    );
    const headerTemplate = preprocessFontsSync(
      preprocessHtmlImagesSync(templateOption(options, 'headerTemplate'), activeDecoder),
      activeFontDecoder
    );
    const footerTemplate = preprocessFontsSync(
      preprocessHtmlImagesSync(templateOption(options, 'footerTemplate'), activeDecoder),
      activeFontDecoder
    );

    this._checkMemoryLimit(limitBytes);

    const rawExtraCss = Array.isArray(options.css)
      ? options.css.join('\n')
      : typeof options.css === 'string'
        ? options.css
        : '';
    const extraCss = preprocessFontsSync(rawExtraCss, activeFontDecoder);
    const { width: pageW, height: pageH } = resolvePageSize(options.pageSize);
    const margin = parseMargin(options.margin);
    const scale = normalizeScale(options.scale);
    const pdfStandardCode = normalizePdfStandard(options.pdfStandard);
    const renderFlags =
      (options.landscape ? 1 : 0) |
      (options.compress === false ? 2 : 0) |
      (options.tagged === true ? 4 : 0) |
      ((pdfStandardCode & 0xf) << 3) |
      (options.preferCssPageSize === false ? 128 : 0);
    const perCallAttachments = Array.isArray(options.attachments)
      ? options.attachments.map(normalizeAttachmentDescriptor)
      : [];
    const creationDate = typeof options.creationDate === 'string' ? options.creationDate.trim() : '';
    const lang = typeof options.lang === 'string' ? options.lang.trim() : '';
    const measureAttr = typeof options.measureAttr === 'string' ? options.measureAttr.trim() : '';

    // If per-call `options.fonts` are passed, use a dedicated ephemeral handle so
    // persistent fonts registered via `engine.registerFont()` are never clobbered.
    const perCallFonts = Array.isArray(options.fonts) && options.fonts.length > 0;
    let handle = 0n;
    let htmlSlice = { ptr: 0, len: 0, allocLen: 0 };
    let cssSlice = { ptr: 0, len: 0, allocLen: 0 };
    let headerSlice = { ptr: 0, len: 0, allocLen: 0 };
    let footerSlice = { ptr: 0, len: 0, allocLen: 0 };
    let dateSlice = { ptr: 0, len: 0, allocLen: 0 };
    let langSlice = { ptr: 0, len: 0, allocLen: 0 };
    let measureSlice = { ptr: 0, len: 0, allocLen: 0 };
    let addedPerCallAttachments = false;
    let setPageTemplates = false;
    let setDocOptions = false;
    let setScale = false;
    let setMeasure = false;
    let renderSucceeded = false;
    let trapped = false;

    try {
      handle = perCallFonts ? this._e.bloodpdf_create() : this._handle;
      if (handle === 0n) {
        throw new BloodPdfError('bloodpdf_create() failed for scoped render');
      }

      if (perCallFonts) {
        const perCallByFamily = new Map();
        const perCallFaceKeys = new Set();
        for (const f of options.fonts) {
          const key = normalizeFontFamily(f && f.family);
          if (key.length > 0) {
            let group = perCallByFamily.get(key);
            if (!group) {
              group = [];
              perCallByFamily.set(key, group);
            }
            group.push(f);
            perCallFaceKeys.add(`${key}\0${normalizeFontWeight(f.weight)}\0${resolveFontItalic(f)}`);
          }
        }
        const emittedFamilies = new Set();
        const deferredShadowed = [];
        // Walk persistent fonts in registration order so persistent family priority
        // (including default / generic fallback at index 0) is preserved, injecting
        // matching per-call faces inline right before the family's first persistent
        // face so per-call overrides win same-family/weight/style ties. Shadowed
        // persistent faces (same family, weight, and style) are deferred to the end
        // so active font IDs (and PDF subset tags) stay identical to a fresh CLI run
        // while preserving missing-glyph fallback.
        for (const f of this._registeredFonts) {
          const key = normalizeFontFamily(f.family);
          if (key.length > 0 && perCallByFamily.has(key) && !emittedFamilies.has(key)) {
            for (const pf of perCallByFamily.get(key)) {
              this._registerFontOnHandle(handle, pf, activeFontDecoder);
            }
            emittedFamilies.add(key);
          }
          const faceKey = `${key}\0${normalizeFontWeight(f.weight)}\0${resolveFontItalic(f)}`;
          if (key.length > 0 && perCallFaceKeys.has(faceKey)) {
            deferredShadowed.push(f);
          } else {
            this._registerFontOnHandle(handle, f);
          }
        }
        // Register remaining per-call fonts (new families not present persistently)
        // in their original order after persistent fonts so they cannot hijack
        // generic (`sans-serif`/`serif`/`monospace`) or default fallback.
        for (const f of options.fonts) {
          const key = normalizeFontFamily(f && f.family);
          if (key.length === 0 || !emittedFamilies.has(key)) {
            this._registerFontOnHandle(handle, f, activeFontDecoder);
          }
        }
        for (const f of deferredShadowed) {
          this._registerFontOnHandle(handle, f);
        }
        for (const img of this._registeredImages) {
          this._registerImageOnHandle(handle, img.name, img.data);
        }
        for (const att of this._registeredAttachments) {
          this._registerAttachmentOnHandle(handle, att);
        }
      }

      if (perCallAttachments.length > 0) {
        addedPerCallAttachments = true;
        for (const att of perCallAttachments) {
          this._registerAttachmentOnHandle(handle, att);
        }
      }

      htmlSlice = this._writeString(preparedHtml);
      cssSlice = this._writeString(extraCss);

      if (headerTemplate || footerTemplate) {
        headerSlice = this._writeString(headerTemplate);
        footerSlice = this._writeString(footerTemplate);
        setPageTemplates = true;
        const set = Number(
          this._e.bloodpdf_set_page_templates(
            handle,
            headerSlice.ptr,
            headerSlice.len,
            footerSlice.ptr,
            footerSlice.len
          )
        );
        if (set < 0) {
          throw new BloodPdfError(`bloodpdf_set_page_templates failed (${set})`, { code: set });
        }
      }

      if ((creationDate || lang) && typeof this._e.bloodpdf_set_document_options === 'function') {
        dateSlice = this._writeString(creationDate);
        langSlice = this._writeString(lang);
        setDocOptions = true;
        const setDoc = Number(
          this._e.bloodpdf_set_document_options(
            handle,
            dateSlice.ptr,
            dateSlice.len,
            langSlice.ptr,
            langSlice.len
          )
        );
        if (setDoc < 0) {
          throw new BloodPdfError(`bloodpdf_set_document_options failed (${setDoc})`, {
            code: setDoc,
          });
        }
      }

      if (scale !== 1.0) {
        if (typeof this._e.bloodpdf_set_scale !== 'function') {
          throw new BloodPdfError('Loaded bloodpdf.wasm does not export bloodpdf_set_scale');
        }
        setScale = true;
        const setScaleRc = Number(this._e.bloodpdf_set_scale(handle, scale));
        if (setScaleRc < 0) {
          const errMsg = this._readError(handle);
          throw new BloodPdfError(errMsg || `bloodpdf_set_scale failed (${setScaleRc})`, {
            code: setScaleRc,
          });
        }
      }

      if (measureAttr) {
        if (typeof this._e.bloodpdf_set_measure_attr !== 'function') {
          throw new BloodPdfError('Loaded bloodpdf.wasm does not export bloodpdf_set_measure_attr');
        }
        measureSlice = this._writeString(measureAttr);
        setMeasure = true;
        const setMeasureRc = Number(
          this._e.bloodpdf_set_measure_attr(handle, measureSlice.ptr, measureSlice.len)
        );
        if (setMeasureRc < 0) {
          throw new BloodPdfError(`bloodpdf_set_measure_attr failed (${setMeasureRc})`, {
            code: setMeasureRc,
          });
        }
      }

      let rc;
      if (
        typeof this._e.bloodpdf_set_input === 'function' &&
        typeof this._e.bloodpdf_render_input === 'function'
      ) {
        // Hand the document to the engine and free this copy before rendering, so a document
        // with large data: URIs is not held twice in linear memory during the render.
        const setRc = Number(
          this._e.bloodpdf_set_input(handle, htmlSlice.ptr, htmlSlice.len, cssSlice.ptr, cssSlice.len)
        );
        this._freeSlice(cssSlice);
        cssSlice = { ptr: 0, len: 0, allocLen: 0 };
        this._freeSlice(htmlSlice);
        htmlSlice = { ptr: 0, len: 0, allocLen: 0 };
        if (setRc < 0) {
          throw new BloodPdfError(`bloodpdf_set_input failed (${setRc})`, { code: setRc });
        }
        rc = Number(
          this._e.bloodpdf_render_input(
            handle,
            pageW,
            pageH,
            margin.top,
            margin.right,
            margin.bottom,
            margin.left,
            renderFlags
          )
        );
      } else {
        rc = Number(
          this._e.bloodpdf_render(
            handle,
            htmlSlice.ptr,
            htmlSlice.len,
            cssSlice.ptr,
            cssSlice.len,
            pageW,
            pageH,
            margin.top,
            margin.right,
            margin.bottom,
            margin.left,
            renderFlags
          )
        );
      }

      if (rc < 0) {
        const errMsg = this._readError(handle);
        const warnings = this._readWarnings(handle);
        if (limitBytes !== null && this._e.memory.buffer.byteLength > limitBytes) {
          trapped = true;
          this._checkMemoryLimit(limitBytes);
        }
        throw new BloodPdfError(errMsg || `bloodpdf_render failed (${rc})`, {
          code: rc,
          warnings,
        });
      }
      renderSucceeded = true;

      const outLen = Number(this._e.bloodpdf_output_len(handle)) >>> 0;
      const pageCount = Number(this._e.bloodpdf_page_count(handle)) >>> 0;
      const warnings = this._readWarnings(handle);
      const measurements = measureAttr ? this._readMeasurements(handle) : undefined;

      let pdf = new Uint8Array(0);
      const OUT_CHUNK = 1 << 20;
      if (outLen > OUT_CHUNK && typeof this._e.bloodpdf_copy_output_range === 'function') {
        // Read a large PDF through one 1 MiB buffer instead of a second full-size copy in Wasm.
        pdf = new Uint8Array(outLen);
        const bufPtr = this._e.blood_alloc(OUT_CHUNK, 16) >>> 0;
        if (bufPtr === 0) {
          throw new BloodPdfError(`Wasm blood_alloc(${OUT_CHUNK}) failed for PDF output`);
        }
        let copyTrapped = false;
        try {
          let off = 0;
          while (off < outLen) {
            const n = Number(this._e.bloodpdf_copy_output_range(handle, off, bufPtr, OUT_CHUNK));
            if (n <= 0) {
              throw new BloodPdfError(`bloodpdf_copy_output_range failed (${n})`, { code: n });
            }
            pdf.set(new Uint8Array(this._e.memory.buffer, bufPtr, n), off);
            off += n;
          }
        } catch (err) {
          if (err instanceof WebAssembly.RuntimeError) {
            copyTrapped = true;
          }
          throw err;
        } finally {
          if (!copyTrapped) {
            this._e.blood_free(bufPtr, OUT_CHUNK);
          }
        }
      } else if (outLen > 0) {
        const outPtr = this._e.blood_alloc(outLen, 16) >>> 0;
        if (outPtr === 0) {
          throw new BloodPdfError(`Wasm blood_alloc(${outLen}) failed for PDF output`);
        }
        let copyTrapped = false;
        try {
          const copied = Number(this._e.bloodpdf_copy_output(handle, outPtr, outLen));
          if (copied < 0) {
            throw new BloodPdfError(`bloodpdf_copy_output failed (${copied})`, { code: copied });
          }
          // Copy out of Wasm linear memory into an independent JS Uint8Array.
          pdf = new Uint8Array(this._e.memory.buffer, outPtr, copied).slice();
        } catch (err) {
          if (err instanceof WebAssembly.RuntimeError) {
            copyTrapped = true;
          }
          throw err;
        } finally {
          if (!copyTrapped) {
            this._e.blood_free(outPtr, outLen);
          }
        }
      }

      // Immediately release internal PDF buffer in Wasm heap to keep memory footprint low.
      this._e.bloodpdf_free_output(handle);

      // Enforce optional Wasm linear-memory budget (recovers cleanly to a fresh instance if exceeded).
      if (limitBytes !== null && this._e.memory.buffer.byteLength > limitBytes) {
        trapped = true;
        this._checkMemoryLimit(limitBytes);
      }

      const renderMs = Math.max(0, nowMs() - t0);
      return {
        pdf,
        pageCount,
        renderMs,
        bytes: pdf.byteLength,
        warnings,
        ...(measurements && { measurements }),
      };
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        trapped = true;
        this._recoverFromTrap(err);
      }
      throw err;
    } finally {
      if (!trapped) {
        try {
          this._freeSlice(measureSlice);
          this._freeSlice(langSlice);
          this._freeSlice(dateSlice);
          this._freeSlice(footerSlice);
          this._freeSlice(headerSlice);
          this._freeSlice(cssSlice);
          this._freeSlice(htmlSlice);
          if (perCallFonts && handle !== 0n) {
            this._e.bloodpdf_destroy(handle);
          } else if (handle !== 0n) {
            if (!renderSucceeded) {
              if (setPageTemplates) {
                this._e.bloodpdf_set_page_templates(handle, 0, 0, 0, 0);
              }
              if (setDocOptions && typeof this._e.bloodpdf_set_document_options === 'function') {
                this._e.bloodpdf_set_document_options(handle, 0, 0, 0, 0);
              }
              if (setScale && typeof this._e.bloodpdf_set_scale === 'function') {
                this._e.bloodpdf_set_scale(handle, 1.0);
              }
              if (setMeasure) this._e.bloodpdf_set_measure_attr(handle, 0, 0);
            }
            if (addedPerCallAttachments) {
              this._e.bloodpdf_clear_attachments(handle);
              for (const att of this._registeredAttachments) {
                this._registerAttachmentOnHandle(handle, att);
              }
            }
          }
        } catch (cleanupErr) {
          // Any failure or Wasm trap during cleanup re-instantiates cleanly so no
          // per-call templates, options, or attachments can leak to the next render.
          this._recoverFromTrap(cleanupErr);
        }
      }
    }
  }

  /**
   * Render an HTML document directly to PDF 1.7 bytes (`Uint8Array`).
   * @param {string} html
   * @param {Parameters<BloodPdfEngine['renderDetailed']>[1]} [options]
   * @returns {Uint8Array}
   */
  render(html, options = {}) {
    return this.renderDetailed(html, options).pdf;
  }

  /**
   * Async render supporting async `imageDecoder` (AVIF / lossy WebP) and async `fontDecoder` (WOFF2).
   * @param {string} html
   * @param {Parameters<BloodPdfEngine['renderDetailed']>[1]} [options]
   * @returns {Promise<{ pdf: Uint8Array, pageCount: number, renderMs: number, bytes: number, warnings: string[] }>}
   */
  async renderDetailedAsync(html, options = {}) {
    this._ensureActive();
    if (typeof html !== 'string') {
      throw new TypeError('html must be a string');
    }
    const activeDecoder =
      options.imageDecoder !== undefined ? options.imageDecoder : this._imageDecoder;
    const activeFontDecoder =
      options.fontDecoder !== undefined ? options.fontDecoder : this._fontDecoder;
    const preparedHtml = await preprocessFontsAsync(
      await preprocessHtmlImagesAsync(html, activeDecoder),
      activeFontDecoder
    );
    const templates = {};
    for (const name of ['headerTemplate', 'footerTemplate']) {
      const template = templateOption(options, name);
      if (template) {
        templates[name] = await preprocessFontsAsync(
          await preprocessHtmlImagesAsync(template, activeDecoder),
          activeFontDecoder
        );
      }
    }
    let preparedCss = options.css;
    if (Array.isArray(options.css)) {
      preparedCss = await preprocessFontsAsync(options.css.join('\n'), activeFontDecoder);
    } else if (typeof options.css === 'string') {
      preparedCss = await preprocessFontsAsync(options.css, activeFontDecoder);
    }
    let preparedFonts = options.fonts;
    if (Array.isArray(options.fonts) && options.fonts.length > 0) {
      preparedFonts = await Promise.all(
        options.fonts.map(async (f) => {
          const dec = typeof f.fontDecoder === 'function' ? f.fontDecoder : activeFontDecoder;
          if (typeof dec !== 'function') return f;
          const raw = toUint8Array(f.data);
          if (!isWoff2Bytes(raw)) return f;
          const transcoded = await transcodeFontBytesAsync(raw, dec);
          return { ...f, data: transcoded, fontDecoder: null };
        })
      );
    }
    return this.renderDetailed(preparedHtml, {
      ...options,
      css: preparedCss,
      fonts: preparedFonts,
      ...templates,
      imageDecoder: null,
      fontDecoder: null,
    });
  }

  /**
   * Async render returning PDF 1.7 bytes (`Uint8Array`).
   * @param {string} html
   * @param {Parameters<BloodPdfEngine['renderDetailed']>[1]} [options]
   * @returns {Promise<Uint8Array>}
   */
  async renderAsync(html, options = {}) {
    return (await this.renderDetailedAsync(html, options)).pdf;
  }

  /**
   * Release the underlying Wasm engine handle.
   */
  dispose() {
    if (!this._disposed && this._handle !== 0n) {
      try {
        this._e.bloodpdf_destroy(this._handle);
      } catch {
        // Ignore trap during disposal
      }
      this._handle = 0n;
      this._registeredFonts = [];
      this._registeredImages = [];
      this._registeredAttachments = [];
      this._disposed = true;
    }
  }
}

function isEngineOptionsObject(arg) {
  if (!arg || typeof arg !== 'object') return false;
  if (arg instanceof Uint8Array || arg instanceof ArrayBuffer || ArrayBuffer.isView(arg)) return false;
  if (arg instanceof WebAssembly.Module || arg instanceof URL) return false;
  if (typeof Response !== 'undefined' && arg instanceof Response) return false;
  return true;
}

/**
 * Load `bloodpdf.wasm`, verify ZERO host imports, and return a ready `BloodPdfEngine`.
 * Supports `createEngine()`, `createEngine(wasmSource)`, `createEngine({ wasmSource, maxMemoryBytes, imageDecoder })`,
 * and `createEngine(wasmSource, { maxMemoryBytes, imageDecoder })`.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | WebAssembly.Module | URL | Response | string | { wasmSource?: any, maxMemoryBytes?: number, imageDecoder?: (bytes: Uint8Array, mime: string) => any }} [wasmSourceOrOptions]
 * @param {{ maxMemoryBytes?: number, imageDecoder?: (bytes: Uint8Array, mime: string) => any }} [options]
 * @returns {Promise<BloodPdfEngine>}
 */
export async function createEngine(wasmSourceOrOptions, options = {}) {
  let wasmSource = wasmSourceOrOptions;
  let config = options || {};
  if (isEngineOptionsObject(wasmSourceOrOptions)) {
    config = wasmSourceOrOptions;
    wasmSource = wasmSourceOrOptions.wasmSource;
  }
  const maxMemoryBytes = normalizeMaxMemoryBytes(config.maxMemoryBytes);

  const { module, byteLength } = await loadWasmModule(wasmSource);

  const imports = WebAssembly.Module.imports(module);
  if (imports.length !== 0) {
    const names = imports.map((i) => `${i.module}.${i.name}`).join(', ');
    throw new BloodPdfError(
      `bloodpdf.wasm must have 0 host imports, found ${imports.length}: ${names}`
    );
  }

  const instance = await WebAssembly.instantiate(module, {});
  const e = instance.exports;
  const required = [
    'blood_alloc',
    'blood_free',
    'bloodpdf_abi_version',
    'bloodpdf_create',
    'bloodpdf_destroy',
    'bloodpdf_reset',
    'bloodpdf_clear_fonts',
    'bloodpdf_register_font',
    'bloodpdf_set_page_templates',
    'bloodpdf_render',
    'bloodpdf_output_len',
    'bloodpdf_copy_output',
    'bloodpdf_free_output',
    'bloodpdf_page_count',
    'bloodpdf_warnings_len',
    'bloodpdf_copy_warnings',
    'bloodpdf_error_len',
    'bloodpdf_copy_error',
  ];
  if (!(e.memory instanceof WebAssembly.Memory)) {
    throw new BloodPdfError('bloodpdf.wasm is missing exported WebAssembly.Memory');
  }
  for (const name of required) {
    if (typeof e[name] !== 'function') {
      throw new BloodPdfError(`bloodpdf.wasm is missing required export: ${name}`);
    }
  }
  if (typeof e.__wasm_call_ctors === 'function') {
    e.__wasm_call_ctors();
  }

  return new BloodPdfEngine(instance, module, byteLength, {
    maxMemoryBytes,
    imageDecoder: config.imageDecoder,
    fontDecoder: config.fontDecoder,
  });
}

/** @type {Promise<BloodPdfEngine> | null} */
let defaultEnginePromise = null;

async function getDefaultEngine(wasmSource) {
  if (wasmSource !== undefined) {
    return createEngine(wasmSource);
  }
  if (!defaultEnginePromise) {
    defaultEnginePromise = createEngine().catch((err) => {
      defaultEnginePromise = null;
      throw err;
    });
  }
  return defaultEnginePromise;
}

/**
 * Convenience helper: render HTML (+ optional CSS, fonts, pageSize, landscape, margin)
 * into a deterministic PDF `Uint8Array` along with page count and render timing metrics.
 * @param {string} html
 * @param {Parameters<BloodPdfEngine['renderDetailed']>[1] & { wasmSource?: Parameters<typeof createEngine>[0] }} [options]
 * @returns {Promise<{ pdf: Uint8Array, pageCount: number, renderMs: number, bytes: number, warnings: string[] }>}
 */
export async function renderPdfDetailed(html, options = {}) {
  const customSource = options && options.wasmSource !== undefined;
  const engine = await getDefaultEngine(options?.wasmSource);
  try {
    if (typeof options?.fontDecoder === 'function' || typeof options?.imageDecoder === 'function') {
      return await engine.renderDetailedAsync(html, options);
    }
    return engine.renderDetailed(html, options);
  } finally {
    if (customSource) {
      engine.dispose();
    }
  }
}

/**
 * Convenience helper: render HTML (+ optional CSS, fonts, pageSize, landscape, margin)
 * directly to deterministic PDF 1.7 bytes (`Uint8Array`).
 * @param {string} html
 * @param {Parameters<typeof renderPdfDetailed>[1]} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function renderPdf(html, options = {}) {
  const result = await renderPdfDetailed(html, options);
  return result.pdf;
}

export default {
  createEngine,
  renderPdf,
  renderPdfDetailed,
  BloodPdfEngine,
  BloodPdfError,
  PAGE_SIZES,
  parseLengthPt,
  parseMargin,
  resolvePageSize,
};
