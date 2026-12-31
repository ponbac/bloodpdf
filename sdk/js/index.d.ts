export type WasmSource =
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | WebAssembly.Module
  | URL
  | Response
  | string;

/**
 * Bytes in an `ArrayBuffer` of their own, so `new Blob([pdf])`, `new Response(pdf)` and
 * `crypto.subtle` take them. This is `Uint8Array<ArrayBuffer>` from TypeScript 5.7 on.
 */
export type PdfBytes = ReturnType<Uint8Array['slice']>;

export type PageSizeName =
  | 'A0'
  | 'A1'
  | 'A2'
  | 'A3'
  | 'A4'
  | 'A5'
  | 'A6'
  | 'Letter'
  | 'Legal'
  | 'Tabloid'
  | 'Ledger';

export type PdfStandard =
  | 'none'
  | 'pdfa-2b'
  | 'pdfa-2u'
  | 'pdfa-2a'
  | 'pdfa-3b'
  | 'pdfa-3u'
  | 'pdfa-3a'
  | 'pdfua-1';

export type AfRelationship =
  | 'data'
  | 'source'
  | 'alternative'
  | 'supplement'
  | 'unspecified';

export interface PdfAttachment {
  name: string;
  data: Uint8Array | ArrayBuffer | ArrayBufferView | string;
  mimeType?: string;
  description?: string;
  relationship?: AfRelationship;
}

export interface CustomPageSize {
  width: number | string;
  height: number | string;
}

export type PageSizeOption = PageSizeName | (string & {}) | CustomPageSize;

export interface MarginBox {
  top?: number | string;
  right?: number | string;
  bottom?: number | string;
  left?: number | string;
}

export type MarginOption = number | string | MarginBox;

export interface FontInput {
  family: string;
  weight?: number | 'normal' | 'regular' | 'bold' | string;
  style?: 'normal' | 'italic' | 'oblique' | boolean;
  /** Backwards-compatible boolean alias for `style: 'italic'` (used when `style` is omitted). */
  italic?: boolean;
  data: Uint8Array | ArrayBuffer | ArrayBufferView;
  /** Optional decoder hook to transcode WOFF 2.0 (`wOF2`) bytes to TTF or WOFF 1.0. */
  fontDecoder?: FontDecoder;
}

export type FontDecoderResult =
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | null
  | undefined;

export type FontDecoder = (
  data: Uint8Array,
  mimeType: string
) => FontDecoderResult | Promise<FontDecoderResult>;

export interface RegisterFontOptions {
  weight?: number | 'normal' | 'regular' | 'bold' | string;
  style?: 'normal' | 'italic' | 'oblique' | boolean;
  italic?: boolean;
  fontDecoder?: FontDecoder;
}

export interface DecodedRgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array | Uint8ClampedArray;
}

export type ImageDecoderResult =
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | DecodedRgbaImage
  | null
  | undefined;

export type ImageDecoder = (
  bytes: Uint8Array,
  mime: string
) => ImageDecoderResult | Promise<ImageDecoderResult>;

export interface EngineOptions {
  wasmSource?: WasmSource;
  /** Optional Wasm linear-memory budget in bytes; throws `BloodPdfError` & recovers cleanly if exceeded. */
  maxMemoryBytes?: number;
  /** Optional decoder hook for external formats (e.g. AVIF / lossy WebP) without bloating Wasm. */
  imageDecoder?: ImageDecoder;
  /** Optional decoder hook to transcode WOFF 2.0 (`wOF2`) fonts to TTF/WOFF1 without bloating Wasm. */
  fontDecoder?: FontDecoder;
}

export interface RenderOptions {
  css?: string | string[];
  fonts?: FontInput[];
  pageSize?: PageSizeOption;
  landscape?: boolean;
  /**
   * When `true` (default), CSS `@page { size }` overrides `pageSize`.
   * Set `false` to match Chrome/Puppeteer's `preferCSSPageSize: false` so `pageSize` wins.
   */
  preferCssPageSize?: boolean;
  /** Print scale factor between 0.1 and 2.0 (default: 1.0), matching Chrome `Page.printToPDF({ scale })`. */
  scale?: number;
  /** Compress PDF page content streams with FlateDecode (default: true). Set false for fastest rendering. */
  compress?: boolean;
  /** Include PDF structure tags for assistive technology (default: false). */
  tagged?: boolean;
  /** ISO PDF standard compliance profile (e.g. `'pdfa-2b'`, `'pdfa-3a'`, `'pdfua-1'`). */
  pdfStandard?: PdfStandard;
  /** Embedded file attachments (`/EmbeddedFiles` + `/AF`) to include in this render. */
  attachments?: PdfAttachment[];
  /** Optional deterministic ISO-8601 UTC timestamp (default: `'2026-01-01T00:00:00Z'`). */
  creationDate?: string;
  /** Optional BCP-47 document language override (e.g. `'en-US'`, `'de-DE'`). */
  lang?: string;
  margin?: MarginOption;
  /**
   * HTML printed in the top margin of every page, with the meaning Puppeteer and Playwright give it.
   * Elements with the class `pageNumber`, `totalPages` or `title` are filled in for each page.
   * Text starts at 1px, as in Chrome, so set a `font-size`.
   */
  headerTemplate?: string;
  /** HTML printed in the bottom margin of every page. See `headerTemplate`. */
  footerTemplate?: string;
  /**
   * Name of an attribute, for example `'data-measure'`. Every element that has it is measured, and
   * the result of `renderDetailed` has `measurements`. The PDF stays the same.
   */
  measureAttr?: string;
  /** Optional per-render Wasm linear-memory budget override in bytes. */
  maxMemoryBytes?: number;
  /** Optional per-render decoder hook for AVIF / lossy WebP data URIs. */
  imageDecoder?: ImageDecoder;
  /** Optional per-render decoder hook for WOFF 2.0 (`data:font/woff2`) data URIs and `options.fonts`. */
  fontDecoder?: FontDecoder;
}

export interface TopLevelRenderOptions extends RenderOptions {
  wasmSource?: WasmSource;
}

/**
 * Where the layout places an element and whether its content fits. All lengths are in CSS px with up to four
 * decimals, and don't include CSS transforms on the element or around it. Sizes are those before the
 * print `scale`, and before content that is too wide for the page is shrunk to fit it, so they can be larger
 * than on paper. Content is too tall for its box when
 * `scrollHeight` exceeds `clientHeight` by more than rounding: `scrollHeight - clientHeight > 0.5`.
 */
export interface ElementMeasurement {
  /** The value of the attribute named by `measureAttr`. */
  value: string;
  /**
   * The page the element starts on, from 1. `null`, with every length 0, for boxes that the
   * layout leaves out: those of `display: none` and inline elements, for example, table row groups,
   * running elements, footnotes, and most positioned boxes that a parent clips completely. A clipped
   * box that the layout keeps has a page, also when nothing of it shows.
   */
  page: number | null;
  /** The left edge of the border box, from the left edge of the paper. */
  x: number;
  /** The top edge of the border box, from the top edge of the paper. */
  y: number;
  /** The width of the border box. */
  width: number;
  /** The height of the border box, also when the element continues on later pages. */
  height: number;
  /** The size inside the borders, as `Element.clientWidth`. For a table it includes the borders, as in the browser. */
  clientWidth: number;
  /** The size inside the borders, as `Element.clientHeight`. For a table it includes the borders, as in the browser. */
  clientHeight: number;
  /** The width of the content, also what `overflow: hidden` cuts off, as `Element.scrollWidth`. */
  scrollWidth: number;
  /** The height of the content, also what `overflow: hidden` cuts off, as `Element.scrollHeight`. */
  scrollHeight: number;
}

export interface RenderDetailedResult {
  pdf: PdfBytes;
  pageCount: number;
  renderMs: number;
  bytes: number;
  warnings: string[];
  /** The elements with the attribute named by `measureAttr`, in document order. Only set with `measureAttr`. */
  measurements?: ElementMeasurement[];
}

export const PAGE_SIZES: Readonly<{
  A0: Readonly<{ width: number; height: number }>;
  A1: Readonly<{ width: number; height: number }>;
  A2: Readonly<{ width: number; height: number }>;
  A3: Readonly<{ width: number; height: number }>;
  A4: Readonly<{ width: number; height: number }>;
  A5: Readonly<{ width: number; height: number }>;
  A6: Readonly<{ width: number; height: number }>;
  Letter: Readonly<{ width: number; height: number }>;
  Legal: Readonly<{ width: number; height: number }>;
  Tabloid: Readonly<{ width: number; height: number }>;
  Ledger: Readonly<{ width: number; height: number }>;
}>;

export class BloodPdfError extends Error {
  code: number;
  warnings: string[];
  cause?: unknown;
  constructor(message: string, details?: { code?: number; warnings?: string[]; cause?: unknown });
}

export function parseLengthPt(value: number | string): number;
export function parseMargin(
  margin?: MarginOption | null
): { top: number; right: number; bottom: number; left: number };
export function resolvePageSize(
  pageSize?: PageSizeOption | null
): { width: number; height: number };

export class BloodPdfEngine {
  readonly abiVersion: number;
  readonly imports: WebAssembly.ModuleImportDescriptor[];
  readonly wasmBytesLength: number | null;
  readonly memoryBytes: number;

  registerFont(font: FontInput, options?: { fontDecoder?: FontDecoder }): number;
  registerFont(
    family: string,
    data: Uint8Array | ArrayBuffer | ArrayBufferView,
    options?: RegisterFontOptions
  ): number;
  clearFonts(): void;
  registerImage(name: string, data: Uint8Array | ArrayBuffer | ArrayBufferView): number;
  clearImages(): void;
  registerAttachment(attachment: PdfAttachment): number;
  clearAttachments(): void;
  reset(): void;
  render(html: string, options?: RenderOptions): PdfBytes;
  renderDetailed(html: string, options?: RenderOptions): RenderDetailedResult;
  renderAsync(html: string, options?: RenderOptions): Promise<PdfBytes>;
  renderDetailedAsync(html: string, options?: RenderOptions): Promise<RenderDetailedResult>;
  dispose(): void;
}

export function createEngine(
  wasmSourceOrOptions?: WasmSource | EngineOptions,
  options?: Omit<EngineOptions, 'wasmSource'>
): Promise<BloodPdfEngine>;
export function renderPdf(
  html: string,
  options?: TopLevelRenderOptions
): Promise<PdfBytes>;
export function renderPdfDetailed(
  html: string,
  options?: TopLevelRenderOptions
): Promise<RenderDetailedResult>;

declare const _default: {
  createEngine: typeof createEngine;
  renderPdf: typeof renderPdf;
  renderPdfDetailed: typeof renderPdfDetailed;
  BloodPdfEngine: typeof BloodPdfEngine;
  BloodPdfError: typeof BloodPdfError;
  PAGE_SIZES: typeof PAGE_SIZES;
  parseLengthPt: typeof parseLengthPt;
  parseMargin: typeof parseMargin;
  resolvePageSize: typeof resolvePageSize;
};

export default _default;
