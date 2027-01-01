# `bloodpdf` — Zero-Import HTML/CSS-to-PDF Engine for JavaScript & TypeScript

Zero-dependency ESM + TypeScript SDK wrapping `bloodpdf.wasm` — a pure-Blood (`caps: []`, zero `unsafe`), **0-host-import** WebAssembly HTML5 + CSS3 Paged Media to PDF 1.7 engine.

- **0.9998 SSIM (Mean MAE 0.03) Chrome 159 1:1 visual parity** across 46 Chrome verification cases (Arabic/Persian RTL `1.0000`, 14 world scripts `0.9987`), plus **100% pass** on Unicode 18.0 `BidiCharacterTest` (`91,707/91,707`), `ArabicShaping` (`400/400`), and official `PngSuite` (`176/176`)
- **`O(1)` streaming memory & extreme speed**: 51-page stress doc in **`17.9 ms` warm Wasm (`14.4 ms` uncompressed)** at **`4.19 MiB` linear memory** (`10.2 ms` Native CLI; **1,001 pages in `169.8 ms` = `5,895 pages/sec`** at **`6.34 MiB` RSS**), with optional `maxMemoryBytes` cap and `compress: false` mode
- **SSRF-impossible by construction**: `WebAssembly.Module.imports(mod).length === 0` — zero network, zero filesystem, safe for untrusted HTML
- **100% byte-for-byte deterministic** — identical SHA-256 across Node.js, Browsers, Cloudflare Workers, Deno, Bun, and Native CLI
- **ISO PDF Standards (veraPDF 1.30.0 verified)**: Built-in **PDF/A-2b/2u/2a**, **PDF/A-3b/3u/3a** (including **Factur-X 1.0 / ZUGFeRD 2.x / XRechnung** embedded XML + automatic XMP extension), and **PDF/UA-1** with Blink-precedence WAI-ARIA 1.2 & AccName 1.2 ([full standards guide](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md))
- **Compact Wasm bundle (`1.74 MiB` raw / `695 KiB` Brotli)** with zero-copy OpenType GDEF/GSUB/GPOS shaping + UAX #9 BiDi, TrueType (`.ttf`) & WOFF 1.0 subsetting, PNG `/Predictor 15` fast-path + persistent engine image cache (`registerImage`), JPEG/BMP/GIF, inline SVG, Flexbox, CSS Grid (`subgrid`), `@container`, `@property`, repeating `<thead>`, bookmarks, and links

## Installation

```sh
npm install bloodpdf
```

## Quick Start

### Node.js

```js
import { readFileSync, writeFileSync } from 'node:fs';
import { createEngine, renderPdf } from 'bloodpdf';

// One-shot render
const pdf = await renderPdf('<h1>Hello from bloodpdf</h1><p>Deterministic PDF 1.7</p>', {
  css: 'h1 { color: #b91c1c; }',
  pageSize: 'A4',
  margin: '15mm',
});
writeFileSync('hello.pdf', pdf);

// Persistent engine with UTF-8 TrueType fonts (zero re-copy across renders)
const engine = await createEngine();
engine.registerFont({
  family: 'IBM Plex Sans',
  weight: 400,
  data: readFileSync('./IBMPlexSans-Regular.ttf'),
});
engine.registerFont({
  family: 'IBM Plex Sans',
  weight: 700,
  data: readFileSync('./IBMPlexSans-Bold.ttf'),
});

const { pdf: invoice, pageCount, renderMs } = engine.renderDetailed(
  `<h1 style="font-family: 'IBM Plex Sans'">Invoice — €3,180.00 · ₺114.600,00 ✓</h1>`,
  { pageSize: 'A4', margin: '15mm' }
);
writeFileSync('invoice.pdf', invoice);
console.log({ pageCount, renderMs: Number(renderMs.toFixed(2)), bytes: invoice.length });
engine.dispose();
```

### Cloudflare Workers / Edge

```js
import wasmModule from 'bloodpdf/bloodpdf.wasm';
import { createEngine } from 'bloodpdf';

let enginePromise;

export default {
  async fetch(request) {
    enginePromise ??= createEngine(wasmModule);
    const engine = await enginePromise;
    const html = await request.text();
    const pdf = engine.render(html, { pageSize: 'A4', margin: '15mm' });
    return new Response(pdf, {
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': 'inline; filename="document.pdf"',
      },
    });
  },
};
```

### Browser

```js
import { createEngine } from 'bloodpdf';

const engine = await createEngine(new URL('bloodpdf/bloodpdf.wasm', import.meta.url));
const { pdf, pageCount, renderMs } = engine.renderDetailed('<h1>Live Browser PDF</h1>', {
  pageSize: 'A4',
  margin: '15mm',
});
const url = URL.createObjectURL(new Blob([pdf], { type: 'application/pdf' }));
document.querySelector('iframe').src = url;
```

### PDF/A-3 (Factur-X / ZUGFeRD) & PDF/UA-1

```js
const { pdf, warnings } = engine.renderDetailed(invoiceHtml, {
  pageSize: 'A4',
  margin: '15mm',
  pdfStandard: 'pdfa-3a', // 'pdfa-2b' | 'pdfa-2u' | 'pdfa-2a' | 'pdfa-3b' | 'pdfa-3u' | 'pdfa-3a' | 'pdfua-1'
  lang: 'de-DE',
  creationDate: '2026-06-15T10:30:00+02:00',
  attachments: [
    {
      name: 'factur-x.xml',
      data: readFileSync('./factur-x.xml'),
      mimeType: 'text/xml',
      description: 'Factur-X / ZUGFeRD EN 16931 invoice XML',
      relationship: 'alternative', // 'data' | 'source' | 'alternative' | 'supplement' | 'unspecified'
    },
  ],
});
```

See the full **[ISO PDF Standards & ARIA Guide](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md)** for Factur-X/ZUGFeRD conformance detection, Blink WAI-ARIA precedence, veraPDF verification, and diagnostic warnings.

## API Reference

- **`createEngine(wasmSourceOrOptions?, options?)`**: Loads `bloodpdf.wasm` (`Uint8Array | ArrayBuffer | WebAssembly.Module | URL | Response | string`), verifies `WebAssembly.Module.imports(mod).length === 0`, supports optional `{ maxMemoryBytes, imageDecoder, fontDecoder }`, and returns a `BloodPdfEngine`.
- **`engine.registerFont({ family, weight?, style?, italic?, data, fontDecoder? })`** (or **`engine.registerFont(family, data, opts?)`**): Persistently registers a TrueType (`.ttf`), WOFF 1.0 (`.woff`), or (via sync `fontDecoder`) WOFF 2.0 font on the engine handle.
- **`engine.registerImage(name, data)` / `engine.clearImages()`**: Persistently registers & pre-encodes a PNG/JPEG/BMP/GIF image on the engine handle (reference via `<img src="name">` or `<img src="bloodpdf://name">`) for ~0 ms reuse across invoice/report batches.
- **`engine.registerAttachment(attachment)` / `engine.clearAttachments()`**: Persistently registers embedded file attachments (`/EmbeddedFiles` + `/AF`) for PDF/A-3 and general PDFs.
- **`engine.clearFonts()` / `engine.reset()` / `engine.dispose()`**: Manage registered resources and release Wasm memory.
- **`engine.render(html, options?) -> Uint8Array`**: Synchronous deterministic PDF 1.7 rendering (`options.compress = false` disables Flate compression; `options.scale` scales `0.1..2.0` matching Chrome `printToPDF`).
- **`options.pdfStandard` / `options.attachments` / `options.creationDate` / `options.lang`**: Target ISO compliance profiles (`'pdfa-2b'`, `'pdfa-2u'`, `'pdfa-2a'`, `'pdfa-3b'`, `'pdfa-3u'`, `'pdfa-3a'`, `'pdfua-1'`), per-render associated files, deterministic ISO-8601 timestamps, and BCP-47 language overrides.
- **`engine.render(html, { tagged: true })`** includes PDF structure tags for assistive technology. Tagging is off by default for plain PDF 1.7 and automatically enabled for `pdfa-2a`, `pdfa-3a`, and `pdfua-1`.
- **`options.headerTemplate` / `options.footerTemplate`**: HTML printed in the top and bottom margin of every page, with the meaning Puppeteer and Playwright give them. Elements with the class `pageNumber`, `totalPages` or `title` are filled in for each page.
- **`engine.renderDetailed(html, options?) -> { pdf, pageCount, renderMs, bytes, warnings }`**: Synchronous rendering with telemetry and compliance/layout warnings.
- **`options.measureAttr`**: Name of an attribute, for example `'data-measure'`. `renderDetailed` then also returns `measurements`: for each element with the attribute, in document order, its `value`, the `page` it starts on (from 1), its border box on that page (`x`, `y`, `width`, `height`) and `clientWidth`, `clientHeight`, `scrollWidth` and `scrollHeight` as in the browser, in CSS px with up to four decimals and without CSS transforms. `x` and `y` are on the paper, the sizes are those before `scale` and before content that is too wide for the page is shrunk to fit it. To find content that doesn't fit, look for `scrollHeight - clientHeight > 0.5`. `page` is `null` for boxes that the layout leaves out: those of `display: none` and inline elements, for example, table row groups, running elements, footnotes, and most positioned boxes that a parent clips completely. The result reports where the layout places an element, so a clipped box that the layout keeps has a `page`, also when nothing of it shows. Sizes are those before page breaks. An element that is split between columns has the height of all its parts together.
- **`engine.renderAsync(html, options?)` / `engine.renderDetailedAsync(html, options?)`**: Async rendering with optional `imageDecoder` hook (AVIF / lossy WebP) and `fontDecoder` hook (WOFF 2.0 transcoding via e.g. `wawoff2` without bloating Wasm).
- **`renderPdf(html, options?) -> Promise<Uint8Array>`**: One-shot async helper using a cached default engine.
- **`renderPdfDetailed(html, options?) -> Promise<RenderDetailedResult>`**: One-shot async helper with full metrics.

## Links

- Live Studio: [ilyasakin.dev/bloodpdf](https://ilyasakin.dev/bloodpdf/) · [bloodpdf.bloodpkgs.org](https://bloodpdf.bloodpkgs.org/)
- ISO PDF Standards Guide (PDF/A-2, PDF/A-3 / Factur-X, PDF/UA-1): [docs/pdf-standards.md](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md)
- Source & Docs: [github.com/ilyasakin/bloodpdf](https://github.com/ilyasakin/bloodpdf)
- License: MIT © 2026 İlyas Akın
