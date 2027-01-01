# `bloodpdf` — Zero-Import HTML/CSS-to-PDF Engine for Python

Python SDK wrapping `bloodpdf.wasm` — a pure-Blood (`caps: []`, zero `unsafe`), **0-host-import** WebAssembly HTML5 + CSS3 Paged Media to PDF 1.7 engine powered by Wasmtime.

- **0.9998 SSIM (Mean MAE 0.03) Chrome 159 1:1 visual parity** across 46 Chrome verification cases
- **SSRF-impossible by construction**: `bloodpdf.wasm` declares **0 WebAssembly host imports** — zero network, zero filesystem, safe for untrusted HTML
- **100% byte-for-byte deterministic** — identical SHA-256 across Python, Node.js, .NET, Browser Wasm, and Native CLI
- **ISO PDF Standards (veraPDF 1.30.0 verified)**: Built-in **PDF/A-2b/2u/2a**, **PDF/A-3b/3u/3a** (including **Factur-X 1.0 / ZUGFeRD 2.x / XRechnung** embedded XML + automatic XMP extension), and **PDF/UA-1** with Blink-precedence WAI-ARIA 1.2 & AccName 1.2 ([full standards guide](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md))
- **Bundled wheel** with `bloodpdf.wasm` included, full TrueType (`.ttf`) UTF-8 subsetting, Flexbox, CSS Grid, repeating `<thead>`, inline SVG, PNG/JPEG, bookmarks, and links

## Installation

```sh
pip install bloodpdf
```

## Quick Start

### One-Shot Rendering

```python
from pathlib import Path
import bloodpdf

pdf_bytes = bloodpdf.render(
    "<h1>Hello from bloodpdf</h1><p>Deterministic, SSRF-impossible PDF 1.7.</p>",
    css="h1 { color: #b91c1c; }",
    page_size="A4",
    margin="15mm",
)
Path("hello.pdf").write_bytes(pdf_bytes)
```

### Persistent Engine with UTF-8 TrueType Fonts

```python
from pathlib import Path
import bloodpdf

with bloodpdf.Engine() as engine:
    engine.register_font("IBM Plex Sans", Path("IBMPlexSans-Regular.ttf").read_bytes(), weight=400)
    engine.register_font("IBM Plex Sans", Path("IBMPlexSans-Bold.ttf").read_bytes(), weight=700)

    result = engine.render_detailed(
        "<h1 style=\"font-family: 'IBM Plex Sans'\">Invoice — €3,180.00 · ₺114.600,00 ✓</h1>",
        page_size="A4",
        margin="15mm",
    )
    Path("invoice.pdf").write_bytes(result.pdf)
    print(f"Rendered {result.page_count} page(s), {result.bytes} bytes in {result.render_ms:.2f} ms")
```

### PDF/A-3 (Factur-X / ZUGFeRD) & PDF/UA-1

```python
from pathlib import Path
import bloodpdf

with bloodpdf.Engine() as engine:
    engine.register_font("IBM Plex Sans", Path("IBMPlexSans-Regular.ttf").read_bytes(), weight=400)
    result = engine.render_detailed(
        invoice_html,
        page_size="A4",
        margin="15mm",
        pdf_standard="pdfa-3a",  # pdfa-2b/2u/2a, pdfa-3b/3u/3a, or pdfua-1
        lang="de-DE",
        creation_date="2026-06-15T10:30:00+02:00",
        attachments=[
            bloodpdf.PdfAttachment(
                name="factur-x.xml",
                data=Path("factur-x.xml").read_bytes(),
                mime_type="text/xml",
                description="Factur-X / ZUGFeRD EN 16931 invoice XML",
                relationship="alternative",
            )
        ],
    )
    Path("invoice-zugferd.pdf").write_bytes(result.pdf)
```

See the full **[ISO PDF Standards & ARIA Guide](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md)** for Factur-X/ZUGFeRD conformance detection, Blink WAI-ARIA precedence, veraPDF verification, and diagnostic warnings.

## API Reference

- `bloodpdf.Engine(wasm_path=None, *, wasm_bytes=None)` — context-managed engine verifying 0 Wasm host imports.
  - `engine.register_font(family, data, *, weight=400, italic=False) -> int`
  - `engine.register_image(name, data) -> int` / `engine.clear_images()`
  - `engine.register_attachment(name, data, *, mime_type="", description="", relationship="data") -> int` / `engine.clear_attachments()`
  - `engine.clear_fonts()` / `engine.reset()` / `engine.close()`
  - `engine.render(html, *, css=None, page_size=None, landscape=False, prefer_css_page_size=True, scale=1.0, tagged=False, pdf_standard=None, attachments=None, creation_date=None, lang=None, margin=None, fonts=None, header_template=None, footer_template=None) -> bytes`
  - `engine.render_detailed(html, *, css=None, page_size=None, landscape=False, prefer_css_page_size=True, scale=1.0, tagged=False, pdf_standard=None, attachments=None, creation_date=None, lang=None, margin=None, fonts=None, header_template=None, footer_template=None, measure_attr=None) -> RenderResult`
- `measure_attr` names an attribute, for example `"data-measure"`. `result.measurements` then has an `ElementMeasurement` for each element with it, in document order: `value`, `page` (from 1), `x`, `y`, `width`, `height`, `client_width`, `client_height`, `scroll_width` and `scroll_height`, in CSS px. The sizes are those before `scale` and before content that is too wide for the page is shrunk to fit it. To find content that doesn't fit, look for `scroll_height - client_height > 0.5`. `page` is `None` for boxes that the layout leaves out: those of `display: none` and inline elements, for example, table row groups, running elements, footnotes, and most positioned boxes that a parent clips completely. The result reports where the layout places an element, so a clipped box that the layout keeps has a `page`, also when nothing of it shows.
- `scale` scales rendering uniformly between `0.1` and `2.0` (matching Chrome `printToPDF`).
- `pdf_standard` enables ISO compliance (`"pdfa-2b"`, `"pdfa-2u"`, `"pdfa-2a"`, `"pdfa-3b"`, `"pdfa-3u"`, `"pdfa-3a"`, `"pdfua-1"`). `tagged=True` is enabled automatically for `pdfa-2a`, `pdfa-3a`, and `pdfua-1`.
- `bloodpdf.PdfAttachment(name, data, mime_type="", description="", relationship="data")` — embedded file descriptor (`/EmbeddedFiles` + `/AF`).
- `bloodpdf.render(html, ...)` / `bloodpdf.render_detailed(html, ...)` — top-level helpers backed by a cached default `Engine`.
- `bloodpdf.RenderResult` — dataclass with `pdf`, `page_count`, `render_ms`, `warnings`, and `.bytes`.
- `bloodpdf.BloodPdfError` — exception with `.code` and `.warnings`.

## Links

- Live Studio: [ilyasakin.dev/bloodpdf](https://ilyasakin.dev/bloodpdf/) · [bloodpdf.bloodpkgs.org](https://bloodpdf.bloodpkgs.org/)
- ISO PDF Standards Guide (PDF/A-2, PDF/A-3 / Factur-X, PDF/UA-1): [docs/pdf-standards.md](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md)
- Source & Docs: [github.com/ilyasakin/bloodpdf](https://github.com/ilyasakin/bloodpdf)
- License: MIT © 2026 İlyas Akın
