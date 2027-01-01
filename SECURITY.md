# Security Policy

## Scope & Architecture

`bloodpdf` compiles its entire HTML5/CSS3-to-PDF 1.7 engine — tokenizer, CSS cascade, Flexbox/Grid/Table layout, paged-media paginator, TrueType font subsetter, PNG/JPEG decoder, SVG vectorizer, DEFLATE/zlib codec, and deterministic PDF writer (`core/` and `wasm/`) — in pure Blood with:

- **`caps: []` (Zero Capabilities):** Compile-time verified zero host syscalls in `core/` and `wasm/`. The engine has no network, filesystem, process, clock, or environment capabilities.
- **Zero `unsafe`:** No `unsafe` blocks and no `std.Unsafe` usage anywhere in `core/` or `wasm/`.
- **Zero-Import WebAssembly:** `bloodpdf.wasm` compiles with `WebAssembly.Module.imports(mod).length === 0` — it cannot reach browser DOM, `fetch`, `fs`, or any host API.
- **SSRF-Impossible by Construction:** Because `core/` and `wasm/` lack all network and filesystem capabilities, untrusted HTML/CSS/SVG input can never trigger SSRF (`http://169.254.169.254`, local file reads `file:///etc/passwd`, DNS exfiltration, or headless browser exploits). Only inline `data:` URIs and explicitly supplied font buffers are processed.
- **Deterministic Output:** Rendering identical input produces byte-for-byte identical PDF output with no timestamps, random IDs, or host metadata leaks.

> **Pre-alpha notice:** Blood (`blood-lang.org`) is an early pre-alpha compiler whose ownership checker and toolchain are still evolving. Review upstream [Blood security notes](https://github.com/anomalyco/blood/blob/dev/.github/SECURITY.md).

## Reporting a Vulnerability

1. **Preferred:** Open a private report via GitHub Security Advisories on [`ilyasakin/bloodpdf`](https://github.com/ilyasakin/bloodpdf/security/advisories/new).
2. **Email:** Send details and a minimal reproduction to `me@ilyasakin.dev`.
