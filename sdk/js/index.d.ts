export type WasmSource =
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | WebAssembly.Module
  | URL
  | Response
  | string;

export type PageSizeName = 'A4' | 'Letter' | 'Legal' | 'A3' | 'A5';

export interface CustomPageSize {
  width: number | string;
  height: number | string;
}

export type PageSizeOption = PageSizeName | CustomPageSize;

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
}

export interface RenderOptions {
  css?: string | string[];
  fonts?: FontInput[];
  pageSize?: PageSizeOption;
  landscape?: boolean;
  /** Compress PDF page content streams with FlateDecode (default: true). Set false for fastest rendering. */
  compress?: boolean;
  /** Include PDF structure tags for assistive technology (default: false). */
  tagged?: boolean;
  margin?: MarginOption;
  /**
   * HTML printed in the top margin of every page, with the meaning Puppeteer and Playwright give it.
   * Elements with the class `pageNumber`, `totalPages` or `title` are filled in for each page.
   * Text starts at 1px, as in Chrome, so set a `font-size`.
   */
  headerTemplate?: string;
  /** HTML printed in the bottom margin of every page. See `headerTemplate`. */
  footerTemplate?: string;
  /** Optional per-render Wasm linear-memory budget override in bytes. */
  maxMemoryBytes?: number;
  /** Optional per-render decoder hook for AVIF / lossy WebP data URIs. */
  imageDecoder?: ImageDecoder;
}

export interface TopLevelRenderOptions extends RenderOptions {
  wasmSource?: WasmSource;
}

export interface RenderDetailedResult {
  pdf: Uint8Array;
  pageCount: number;
  renderMs: number;
  bytes: number;
  warnings: string[];
}

export const PAGE_SIZES: Readonly<{
  A4: Readonly<{ width: number; height: number }>;
  Letter: Readonly<{ width: number; height: number }>;
  Legal: Readonly<{ width: number; height: number }>;
  A3: Readonly<{ width: number; height: number }>;
  A5: Readonly<{ width: number; height: number }>;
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

  registerFont(font: FontInput): number;
  clearFonts(): void;
  registerImage(name: string, data: Uint8Array | ArrayBuffer | ArrayBufferView): number;
  clearImages(): void;
  reset(): void;
  render(html: string, options?: RenderOptions): Uint8Array;
  renderDetailed(html: string, options?: RenderOptions): RenderDetailedResult;
  renderAsync(html: string, options?: RenderOptions): Promise<Uint8Array>;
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
): Promise<Uint8Array>;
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
