# `bloodpdf` — Zero-Import HTML/CSS-to-PDF Engine for JavaScript & TypeScript

Zero-dependency ESM + TypeScript SDK wrapping `bloodpdf.wasm` — a pure-Blood (`caps: []`, zero `unsafe`), **0-host-import** WebAssembly HTML5 + CSS3 Paged Media to PDF 1.7 engine.

- **0.9983 SSIM (Mean MAE 0.11) Chrome 159 1:1 visual parity** across 29 verification cases (Arabic/Persian RTL `0.9971`, 14 world scripts `0.9920`), plus **100% pass** on Unicode 18.0 `BidiCharacterTest` (`91,707/91,707`), `ArabicShaping` (`400/400`), and official `PngSuite` (`176/176`)
- **`O(1)` streaming memory & extreme speed**: 51-page stress doc in **`17.9 ms` warm Wasm (`14.4 ms` uncompressed)** at **`3.69 MiB` linear memory** (`10.2 ms` Native CLI; **1,001 pages in `169.8 ms` = `5,895 pages/sec`** at **`6.34 MiB` RSS**), with optional `maxMemoryBytes` cap and `compress: false` mode
- **SSRF-impossible by construction**: `WebAssembly.Module.imports(mod).length === 0` — zero network, zero filesystem, safe for untrusted HTML
- **100% byte-for-byte deterministic** — identical SHA-256 across Node.js, Browsers, Cloudflare Workers, Deno, Bun, and Native CLI
- **Sub-megabyte bundle (`< 1 MB`)** with zero-copy OpenType GDEF/GSUB/GPOS shaping + UAX #9 BiDi, TrueType (`.ttf`) subsetting, PNG `/Predictor 15` fast-path + persistent engine image cache (`registerImage`), JPEG/BMP/GIF, inline SVG, Flexbox, CSS Grid, repeating `<thead>`, bookmarks, and links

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

## API Reference

- **`createEngine(wasmSourceOrOptions?, options?)`**: Loads `bloodpdf.wasm` (`Uint8Array | ArrayBuffer | WebAssembly.Module | URL | Response | string`), verifies `WebAssembly.Module.imports(mod).length === 0`, supports optional `{ maxMemoryBytes, imageDecoder }`, and returns a `BloodPdfEngine`.
- **`engine.registerFont({ family, weight?, style?, italic?, data })`**: Persistently registers a TrueType (`.ttf`) font on the engine handle.
- **`engine.registerImage(name, data)` / `engine.clearImages()`**: Persistently registers & pre-encodes a PNG/JPEG/BMP/GIF image on the engine handle (reference via `<img src="name">` or `<img src="bloodpdf://name">`) for ~0 ms reuse across invoice/report batches.
- **`engine.clearFonts()` / `engine.reset()` / `engine.dispose()`**: Manage registered resources and release Wasm memory.
- **`engine.render(html, options?) -> Uint8Array`**: Synchronous deterministic PDF 1.7 rendering (`options.compress = false` disables Flate compression for maximum raw throughput).
- **`engine.render(html, { tagged: true })`** includes PDF structure tags for assistive technology. Tagging is off by default and applies only to the current render.
- **`options.headerTemplate` / `options.footerTemplate`**: HTML printed in the top and bottom margin of every page, with the meaning Puppeteer and Playwright give them. Elements with the class `pageNumber`, `totalPages` or `title` are filled in for each page.
- **`engine.renderDetailed(html, options?) -> { pdf, pageCount, renderMs, bytes, warnings }`**: Synchronous rendering with telemetry and warnings.
- **`engine.renderAsync(html, options?)` / `engine.renderDetailedAsync(html, options?)`**: Async rendering with optional `imageDecoder` hook (for AVIF / lossy WebP transcoding without bloating Wasm).
- **`renderPdf(html, options?) -> Promise<Uint8Array>`**: One-shot async helper using a cached default engine.
- **`renderPdfDetailed(html, options?) -> Promise<RenderDetailedResult>`**: One-shot async helper with full metrics.

## Links

- Live Studio: [ilyasakin.dev/bloodpdf](https://ilyasakin.dev/bloodpdf/) · [bloodpdf.bloodpkgs.org](https://bloodpdf.bloodpkgs.org/)
- Source & Docs: [github.com/ilyasakin/bloodpdf](https://github.com/ilyasakin/bloodpdf)
- License: MIT © 2026 İlyas Akın
