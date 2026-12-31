<p align="center">
  <img src="web/assets/banner.png" alt="bloodpdf — Zero-Import HTML/CSS-to-PDF Engine" width="100%" />
</p>

<p align="center">
  <a href="https://ilyasakin.dev/bloodpdf/"><img src="https://img.shields.io/badge/Live%20Studio-ilyasakin.dev%2Fbloodpdf-e5192e?style=for-the-badge" alt="Live Studio" /></a>
  <a href="https://www.npmjs.com/package/bloodpdf"><img src="https://img.shields.io/npm/v/bloodpdf?style=for-the-badge&logo=npm&color=cb3837" alt="npm" /></a>
  <a href="https://pypi.org/project/bloodpdf/"><img src="https://img.shields.io/pypi/v/bloodpdf?style=for-the-badge&logo=pypi&logoColor=white&color=3775a9" alt="PyPI" /></a>
  <a href="https://www.nuget.org/packages/BloodPdf"><img src="https://img.shields.io/nuget/v/BloodPdf?style=for-the-badge&logo=nuget&color=004880" alt="NuGet" /></a>
  <a href="https://github.com/ilyasakin/homebrew-tap"><img src="https://img.shields.io/badge/Homebrew-bloodpdf-fbb040?style=for-the-badge&logo=homebrew&logoColor=white" alt="Homebrew" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=for-the-badge" alt="MIT License" /></a>
</p>

# bloodpdf

**A fast, deterministic, SSRF-impossible HTML5 & CSS3 Paged Media to PDF 1.7 engine** — written in pure [Blood](https://blood-lang.org) (`caps: []`, zero `unsafe`, zero C dependencies, **0 WebAssembly host imports**).

Replace 400+ MB Headless Chrome, Puppeteer, Playwright, WeasyPrint, or `wkhtmltopdf` containers with a single **`1.6 MiB` (`598 KiB` Brotli)** `.wasm` / native CLI binary featuring **Chrome 159 visual parity (`0.9976 SSIM`, 30/30 cases)**, **`O(1)` streaming memory**, and built-in **veraPDF-verified PDF/A-2, PDF/A-3 (Factur-X / ZUGFeRD / XRechnung), and PDF/UA-1** support across **Node.js, Browsers, Cloudflare Workers, Deno, Bun, Python, .NET, and CLI**.

> **Try it live in your browser (zero server calls):** **[ilyasakin.dev/bloodpdf](https://ilyasakin.dev/bloodpdf/)** · [Mirror](https://ilyasakin.github.io/bloodpdf/) · [BloodPkg](https://bloodpkg.org/pkg/ilyasakin/bloodpdf/bloodpdf/)

---

## Why `bloodpdf`?

| Capability | `bloodpdf` (`caps: []`) | Headless Chrome / Puppeteer | WeasyPrint / `wkhtmltopdf` |
|---|---|---|---|
| **Artifact Footprint** | **`1.6 MiB` Wasm (`598 KiB` Brotli)** (`2.7 MiB` Native CLI) | 400–1,500 MiB browser + OS deps | 80–250 MiB native C/Python stack |
| **Cold Start** | **28–34 ms** | ~1,450 ms | 150–500 ms |
| **100-Page Table Render** | **112 ms** (`24.5×` faster than warm Chrome) | 2,745 ms warm / 4,603 ms cold | 1,000–4,000 ms |
| **Peak Memory** | **8.1–10.6 MiB** (`O(1)` streaming) | 150–1,166+ MiB | 100–500+ MiB |
| **Chrome 159 Visual Parity** | **`0.9976 SSIM`** (`30/30` cases, 100% page-count match) | Native Blink | Divergent / legacy engine |
| **SSRF & Local File Read** | **Mathematically impossible** (`caps: []`, 0 Wasm imports) | Full network & FS stack (SSRF risk) | Network/FS enabled by default |
| **Memory Safety** | **0 `unsafe` blocks** (pure Blood) | Millions of LoC of C/C++ | C/C++ (Cairo, Pango, QtWebKit) |
| **ISO PDF Standards** | **Built-in PDF/A-2, PDF/A-3 (Factur-X / ZUGFeRD), PDF/UA-1** | None natively | Partial / external post-processing |
| **Determinism** | **100% byte-for-byte identical SHA-256** across OS & SDKs | Non-deterministic | Non-deterministic |

---

## Install & Quick Start

```sh
npm i bloodpdf                        # JavaScript / TypeScript (Node, Browser, Workers, Deno, Bun)
pip install bloodpdf                  # Python 3.10+ (bundled zero-import Wasm)
dotnet add package BloodPdf           # .NET 6 / 7 / 8 / 9 / 10 (NuGet)
brew install ilyasakin/tap/bloodpdf   # Native CLI (macOS & Linux)
```

### JavaScript / TypeScript

```js
import { readFileSync, writeFileSync } from 'node:fs';
import { createEngine } from 'bloodpdf';

const engine = await createEngine(); // asserts 0 Wasm host imports
engine.registerFont({
  family: 'IBM Plex Sans',
  weight: 400,
  data: readFileSync('./IBMPlexSans-Regular.ttf'),
});

const { pdf, pageCount, renderMs } = engine.renderDetailed(
  `<h1 style="font-family: 'IBM Plex Sans'">Invoice — €3,180.00 · ₺114.600,00 ✓</h1>`,
  { pageSize: 'A4', margin: '15mm' }
);
writeFileSync('invoice.pdf', pdf);
console.log(`Rendered ${pageCount} page(s) in ${renderMs.toFixed(2)} ms`);
```

### Native CLI

```sh
bloodpdf invoice.html -o invoice.pdf \
  --font web/fonts/IBMPlexSans-Regular.ttf \
  --font web/fonts/IBMPlexSans-Bold.ttf \
  --page-size A4 --margin 15mm
```

<details>
<summary><strong>Python, .NET / C#, Cloudflare Workers &amp; Browser examples</strong></summary>

#### Python

```python
from pathlib import Path
import bloodpdf

with bloodpdf.Engine() as engine:
    engine.register_font("IBM Plex Sans", Path("IBMPlexSans-Regular.ttf").read_bytes(), weight=400)
    result = engine.render_detailed(
        "<h1 style=\"font-family: 'IBM Plex Sans'\">Invoice — €3,180.00 · ₺114.600,00 ✓</h1>",
        page_size="A4",
        margin="15mm",
    )
    Path("invoice.pdf").write_bytes(result.pdf)
```

#### .NET / C#

```csharp
using BloodPdf;

using var engine = new BloodPdfEngine();
engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes("IBMPlexSans-Regular.ttf"), weight: 400);

var result = engine.RenderDetailed(
    "<h1 style=\"font-family: 'IBM Plex Sans'\">Invoice — €3,180.00 · ₺114.600,00 ✓</h1>",
    new RenderOptions { PageSize = PageSize.A4, Margin = "15mm" });
File.WriteAllBytes("invoice.pdf", result.Pdf);
```

#### Cloudflare Workers (Zero-Import Edge PDF)

```js
import bloodpdfWasm from 'bloodpdf/bloodpdf.wasm';
import { createEngine } from 'bloodpdf';

let enginePromise;

export default {
  async fetch(request) {
    enginePromise ??= createEngine(bloodpdfWasm);
    const engine = await enginePromise;
    const pdf = engine.render(await request.text(), { pageSize: 'A4', margin: '15mm' });
    return new Response(pdf, {
      headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="document.pdf"' },
    });
  },
};
```

#### Browser

```js
import { createEngine } from 'bloodpdf';

const engine = await createEngine(new URL('bloodpdf/bloodpdf.wasm', import.meta.url));
const pdf = engine.render('<h1>Live Browser PDF</h1>', { pageSize: 'A4', margin: '15mm' });
document.querySelector('iframe').src = URL.createObjectURL(new Blob([pdf], { type: 'application/pdf' }));
```

</details>

---

## ISO PDF Standards (PDF/A-2, PDF/A-3 / Factur-X, PDF/UA-1)

All 7 compliance profiles pass **veraPDF 1.30.0** with **zero failed rules**, 100% deterministically, with zero external tools:

- **PDF/A-2 (`pdfa-2b`, `pdfa-2u`, `pdfa-2a`):** Embedded sRGB ICC v2.1 OutputIntent, lossless CMYK JPEG `/ICCBased` ICC, mandatory embedded fonts (zero `.notdef`), synchronized `/Info` ↔ uncompressed XMP metadata, complete `/ToUnicode` CMaps.
- **PDF/A-3 (`pdfa-3b`, `pdfa-3u`, `pdfa-3a`):** Arbitrary associated file attachments (`/EmbeddedFiles`, `/AF`, `/AFRelationship`, deterministic MD5 `/CheckSum`) plus **automatic Factur-X 1.0 / ZUGFeRD 2.x / XRechnung** `fx:` XMP extension & conformance detection (`MINIMUM`, `BASIC WL`, `BASIC`, `EN 16931`, `EXTENDED`, `XRECHNUNG`).
- **PDF/UA-1 (`pdfua-1`):** Strict **"Accessible HTML = Accessible PDF/UA-1"** engine — zero silent mutation or fabrication of headings, titles, languages, or alt text, full Chromium Blink-aligned **WAI-ARIA 1.2 & AccName 1.2** precedence, and actionable diagnostics in `warnings`.

```sh
# Hybrid Factur-X / ZUGFeRD PDF/A-3a e-invoice
bloodpdf invoice.html -o invoice-zugferd.pdf \
  --pdf-standard pdfa-3a --lang de-DE --creation-date 2026-06-15T10:30:00+02:00 \
  --font web/fonts/IBMPlexSans-Regular.ttf \
  --attach factur-x.xml:factur-x.xml:text/xml:alternative
```

> **Complete Reference & SDK Examples:** **[`docs/pdf-standards.md`](docs/pdf-standards.md)**

---

## Capabilities & Documentation

| Area | Highlights | Docs |
|---|---|---|
| **HTML5 & CSS3 Layout** | Flexbox, CSS Grid (`subgrid`), repeating `<thead>`/`<tfoot>` tables (`border-collapse`), multicol, floats, Color 4/5 (`oklch`/`oklab`/`color-mix()`/`light-dark()`), `:has()`, `@layer`, `@container`, `@property`, CSS Nesting, `var()`, `calc()`, `linear-gradient()`, `conic-gradient()`, `filter`, `mix-blend-mode`, `box-shadow`, `transform`, `opacity`, native form controls | [Feature Guide](docs/guide.md) |
| **Paged Media & Print** | `@page` (`:first`/`:left`/`:right`), margin boxes (`counter(page)`/`counter(pages)`), Puppeteer-compatible `headerTemplate`/`footerTemplate`, `--scale` (`0.1`–`2.0`), `break-before`/`after`/`inside`, `orphans`/`widows`, `/Outlines` bookmarks, clickable links | [Feature Guide](docs/guide.md) |
| **Typography & Scripts** | Pure-Blood `.ttf` & WOFF 1.0 subsetter (`Type0 / Identity-H` + `/ToUnicode`), OpenType GDEF/GSUB/GPOS shaping, `font-variant-numeric: tabular-nums` (font `tnum`), Unicode 18.0 UAX #9 BiDi (Arabic/Persian RTL `0.9971 SSIM` & 14 world scripts), `COLR` v0/`CPAL` colour emoji, Presentation MathML (`<math>`) | [Feature Guide](docs/guide.md) |
| **Media & Vector SVG** | Pure-Blood PNG (`176/176` PngSuite, alpha `/SMask`), zero-reencode JPEG/CMYK, BMP/GIF, persistent `registerImage` cache, native inline `<svg>` vectorizer | [Feature Guide](docs/guide.md) |
| **ISO Standards & ARIA** | PDF/A-2b/2u/2a, PDF/A-3b/3u/3a (Factur-X / ZUGFeRD / XRechnung), PDF/UA-1, Blink-precedence WAI-ARIA 1.2 & AccName 1.2, veraPDF 1.30.0 verified | [ISO Standards Guide](docs/pdf-standards.md) |
| **Security & SDKs** | Compile-time `caps: []` SSRF/local-file immunity, zero `unsafe`, 0 Wasm host imports; official JS/TS, Python, and .NET SDKs | [`SECURITY.md`](SECURITY.md) · [JS](sdk/js/README.md) · [Python](sdk/python/README.md) · [.NET](sdk/dotnet/BloodPdf/README.md) |

---

## Benchmarks & Binary Sizes

Reproducible benchmark comparing `bloodpdf` (Wasm & Native CLI) against Headless Chrome across real production workloads (`node bench/run.mjs --markdown`):

<!-- BENCHMARKS_START -->
| Workload | Pages | `bloodpdf` Wasm (warm) | `bloodpdf` Native CLI (cold) | Headless Chrome (warm CDP) | Headless Chrome (cold CLI) | Speedup (Warm) |
|---|---:|---:|---:|---:|---:|---:|
| Enterprise SaaS Invoice (1p, USD/EUR + SVG QR) | 1 | **20.0 ms** | 27.9 ms | 138 ms | 1447 ms | **6.9×** |
| Executive Financial Report (multi-page + SVG charts) | 4 | **14.7 ms** | 25.0 ms | 167 ms | 1717 ms | **11.4×** |
| 50-Page Table Stress Test (2,150 rows) | 51 | **56.3 ms** | 45.3 ms | 1551 ms | 3254 ms | **27.5×** |
| 100-Page Table Stress Test (4,300 rows) | 101 | **112 ms** | 176 ms | 2745 ms | 4603 ms | **24.5×** |

| Engine | Artifact Footprint | Cold Start | Peak RSS Memory | Wasm Imports / Attack Surface |
|---|---:|---:|---:|---|
| **`bloodpdf.wasm`** | **1.6 MiB** (`597.5 KiB` br / `729.9 KiB` gz) | **34.1 ms** | **10.6 MiB** (linear memory) | **0 imports (`caps: []`, SSRF-impossible)** |
| **`bloodpdf` Native CLI** | **2.7 MiB** | **27.9 ms** | **8.1 MiB** | Pure Blood core (`caps: []`) |
| Headless Chrome | 1504.4 MiB | 1447 ms | 1166.6 MiB | Full browser + network/FS stack (SSRF risk) |

> Measured on darwin arm64 (Apple M3 Pro), Node v24.24.0 (median of 5 warm Wasm / 3 CLI runs; all 5 IBM Plex UTF-8 TTF fonts loaded; full Flate compression enabled).
<!-- BENCHMARKS_END -->

<!-- RELEASE_SIZES_START -->
| Artifact | Raw | `gzip -9` | `brotli -Z` | Notes |
|---|---:|---:|---:|---|
| `dist/bloodpdf` | 2,780,581 B (2,715.4 KiB) | 1,456,778 B (1,422.6 KiB) | 1,106,087 B (1,080.2 KiB) | Native CLI binary (`arm64`) |
| `dist/bloodpdf.wasm` | 1,639,318 B (1,600.9 KiB) | 747,382 B (729.9 KiB) | 611,827 B (597.5 KiB) | **0 host imports**, `caps: []`, zero `unsafe` |
<!-- RELEASE_SIZES_END -->

---

## Architecture

```mermaid
flowchart LR
  IN["HTML5 + CSS3 + TTF/WOFF Fonts\n(in-memory bytes, zero I/O)"] --> HTML["html.blood\nHTML5 DOM"]
  HTML --> CSS["css.blood\nCascade + @page + Color 4"]
  CSS --> ASSETS["font / text / image / svg.blood\nTTF Subsetter, BiDi, PNG/JPEG/SVG"]
  ASSETS --> LAYOUT["layout.blood\nBlock, Inline, Flex, Grid, Table"]
  LAYOUT --> PAGE["paginate.blood\nFragmentation, thead, Margin Boxes"]
  PAGE --> PDF["pdf.blood + pdf_standards.blood\nPDF 1.7, PDF/A-2/3, PDF/UA-1, XMP"]
  PDF --> OUT["Deterministic PDF Bytes\n(caps: [] — 0 Wasm imports)"]
```

| Package | Path | Capabilities | Role |
|---|---|---|---|
| `bloodpdf` | `core/` | `caps: []` | Pure-Blood HTML5, CSS3, shaping/BiDi, TTF subsetter, PNG/JPEG/SVG, layout, pagination, PDF/A & PDF/UA writer |
| `bloodpdf.wasm` | `wasm/` | `caps: []` | Zero-import WebAssembly ABI (`0` host imports) |
| `bloodpdf.cli` | `cli/` | `[.Stdio, .Env, .Fs]` | Static Native CLI |
| Official SDKs | `sdk/{js,python,dotnet}/` | Zero-import Wasm | [npm](sdk/js/README.md) · [PyPI](sdk/python/README.md) · [NuGet](sdk/dotnet/BloodPdf/README.md) |
| Live Studio & Bench | `web/`, `bench/` | Browser / Node 24 | Interactive 13-preset studio & Chrome parity / speed benchmarks |

---

## Build from Source

Requires [Blood](https://blood-lang.org) `v0.0.25`, Node.js 20+, and `wasm-ld`.

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check && blood test && blood lint   # Pure-Blood unit & integration tests (0 warnings)
./scripts/build.sh --release              # Native CLI + zero-import Wasm (verifies 0 host imports)
node sdk/js/test.mjs && node scripts/test-e2e.mjs
dotnet test sdk/dotnet/BloodPdf.sln
uv run --with wasmtime python -m unittest discover -s sdk/python/tests
```

---

## License

- **Engine, CLI, Wasm, SDKs, Studio, Benchmarks:** [MIT License](LICENSE) © 2026 İlyas Akın
- **Bundled UTF-8 Fonts (`web/fonts/IBMPlex*.ttf`, `web/fonts/NotoSans*.ttf`):** [SIL Open Font License 1.1](web/fonts/OFL-IBM-Plex.txt) © IBM Corp. / [SIL Open Font License 1.1](web/fonts/OFL-Noto-Sans.txt) © Google LLC
