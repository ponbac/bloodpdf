# `bloodpdf` — Zero-Import HTML/CSS-to-PDF Engine for Python

Python SDK wrapping `bloodpdf.wasm` — a pure-Blood (`caps: []`, zero `unsafe`), **0-host-import** WebAssembly HTML5 + CSS3 Paged Media to PDF 1.7 engine powered by Wasmtime.

- **0.9989 SSIM (Mean MAE 0.09) Chrome 159 1:1 visual parity** across 28 verification cases
- **SSRF-impossible by construction**: `bloodpdf.wasm` declares **0 WebAssembly host imports** — zero network, zero filesystem, safe for untrusted HTML
- **100% byte-for-byte deterministic** — identical SHA-256 across Python, Node.js, .NET, Browser Wasm, and Native CLI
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

## API Reference

- `bloodpdf.Engine(wasm_path=None, *, wasm_bytes=None)` — context-managed engine verifying 0 Wasm host imports.
  - `engine.register_font(family, data, *, weight=400, italic=False) -> int`
  - `engine.clear_fonts()` / `engine.reset()` / `engine.close()`
  - `engine.render(html, *, css=None, page_size=None, landscape=False, tagged=False, margin=None, fonts=None, header_template=None, footer_template=None) -> bytes`
  - `engine.render_detailed(html, *, css=None, page_size=None, landscape=False, tagged=False, margin=None, fonts=None, header_template=None, footer_template=None) -> RenderResult`
- `tagged=True` includes PDF structure tags for assistive technology. Tagging is off by default and applies only to the current render.
- `bloodpdf.render(html, ...)` / `bloodpdf.render_detailed(html, ...)` — top-level helpers backed by a cached default `Engine`.
- `bloodpdf.RenderResult` — dataclass with `pdf`, `page_count`, `render_ms`, `warnings`, and `.bytes`.
- `bloodpdf.BloodPdfError` — exception with `.code` and `.warnings`.

## Links

- Live Studio: [ilyasakin.dev/bloodpdf](https://ilyasakin.dev/bloodpdf/) · [bloodpdf.bloodpkgs.org](https://bloodpdf.bloodpkgs.org/)
- Source & Docs: [github.com/ilyasakin/bloodpdf](https://github.com/ilyasakin/bloodpdf)
- License: MIT © 2026 İlyas Akın
