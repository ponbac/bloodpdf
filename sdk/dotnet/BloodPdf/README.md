# `BloodPdf` — Zero-Import HTML/CSS-to-PDF Engine for .NET

Idiomatic .NET SDK (`net6.0+`, compatible with .NET 6/7/8/9/10) embedding `bloodpdf.wasm` — a pure-Blood (`caps: []`, zero `unsafe`), **0-host-import** WebAssembly HTML5 + CSS3 Paged Media to PDF 1.7 engine powered by Wasmtime.

- **0.9998 SSIM (Mean MAE 0.03) Chrome 159 1:1 visual parity** across 46 Chrome verification cases
- **SSRF-impossible by construction**: `bloodpdf.wasm` has **0 WebAssembly host imports** — zero network, zero filesystem, safe for untrusted HTML
- **100% byte-for-byte deterministic** — identical SHA-256 across .NET, Node.js, Python, Browser Wasm, and Native CLI
- **ISO PDF Standards (veraPDF 1.30.0 verified)**: Built-in **PDF/A-2b/2u/2a**, **PDF/A-3b/3u/3a** (including **Factur-X 1.0 / ZUGFeRD 2.x / XRechnung** embedded XML + automatic XMP extension), and **PDF/UA-1** with Blink-precedence WAI-ARIA 1.2 & AccName 1.2 ([full standards guide](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md))
- **Self-contained NuGet package** with embedded `bloodpdf.wasm`, TrueType UTF-8 subsetting, Flexbox, CSS Grid, repeating `<thead>`, inline SVG, PNG/JPEG, bookmarks, and links

## Installation

```sh
dotnet add package BloodPdf
```

## Quick Start

```csharp
using BloodPdf;

using var engine = new BloodPdfEngine();

// Optional: register UTF-8 TrueType fonts once (reused across all renders)
engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes("IBMPlexSans-Regular.ttf"), weight: 400);
engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes("IBMPlexSans-Bold.ttf"), weight: 700);

var result = engine.RenderDetailed(
    """
    <h1 style="font-family: 'IBM Plex Sans'">Invoice — €3,180.00 · ₺114.600,00 ✓</h1>
    <p>Deterministic, SSRF-impossible PDF 1.7 from .NET.</p>
    """,
    new RenderOptions
    {
        Css = "h1 { color: #b91c1c; }",
        PageSize = PageSize.A4,
        Landscape = false,
        Margin = "15mm",
    });

File.WriteAllBytes("invoice.pdf", result.Pdf);
Console.WriteLine($"Rendered {result.PageCount} page(s), {result.Bytes} bytes in {result.RenderMs:F2} ms");
```

### PDF/A-3 (Factur-X / ZUGFeRD) & PDF/UA-1

```csharp
var result = engine.RenderDetailed(
    invoiceHtml,
    new RenderOptions
    {
        PageSize = PageSize.A4,
        Margin = "15mm",
        PdfStandard = PdfStandard.PdfA3a, // PdfA2b/2u/2a, PdfA3b/3u/3a, or PdfUa1
        Lang = "de-DE",
        CreationDate = "2026-06-15T10:30:00+02:00",
        Attachments = new[]
        {
            new PdfAttachment(
                name: "factur-x.xml",
                data: File.ReadAllBytes("factur-x.xml"),
                mimeType: "text/xml",
                description: "Factur-X / ZUGFeRD EN 16931 invoice XML",
                relationship: AfRelationship.Alternative),
        },
    });
```

See the full **[ISO PDF Standards & ARIA Guide](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md)** for Factur-X/ZUGFeRD conformance detection, Blink WAI-ARIA precedence, veraPDF verification, and diagnostic warnings.

## API Overview

- `new BloodPdfEngine()` — loads the embedded zero-import `bloodpdf.wasm` into Wasmtime (asserts 0 host imports).
- `engine.RegisterFont(family, ttfData, weight = 400, italic = false)` — persistently registers a TrueType (`.ttf`) font.
- `engine.RegisterAttachment(attachment)` / `engine.ClearAttachments()` — persistently registers embedded file attachments (`/EmbeddedFiles` + `/AF`).
- `engine.ClearFonts()` / `engine.Reset()` / `engine.Dispose()` — manage registered fonts, attachments, and native Wasmtime resources.
- `engine.Render(html, options?)` — returns deterministic PDF 1.7 `byte[]`.
- `engine.RenderDetailed(html, options?)` — returns `RenderResult` (`Pdf`, `PageCount`, `RenderMs`, `Bytes`, `Warnings`).
- `RenderOptions.Scale` — print scale factor between `0.1` and `2.0` (matching Chrome `printToPDF`).
- `RenderOptions.MeasureAttr` — name of an attribute, for example `"data-measure"`. `RenderResult.Measurements` then has an `ElementMeasurement` for each element with it, in document order: `Value`, `Page` (from 1), `X`, `Y`, `Width`, `Height`, `ClientWidth`, `ClientHeight`, `ScrollWidth` and `ScrollHeight`, in CSS px. The sizes are those before `Scale` and before content that is too wide for the page is shrunk to fit it. To find content that doesn't fit, look for `ScrollHeight - ClientHeight > 0.5`. `Page` is `null` for boxes that the layout leaves out: those of `display: none` and inline elements, for example, table row groups, running elements, footnotes, and most positioned boxes that a parent clips completely. The result reports where the layout places an element, so a clipped box that the layout keeps has a `Page`, also when nothing of it shows.
- `RenderOptions.PdfStandard` / `Attachments` / `CreationDate` / `Lang` — ISO compliance (`PdfStandard.PdfA2b`..`PdfA3a`, `PdfStandard.PdfUa1`), associated files (`PdfAttachment` + `AfRelationship`), deterministic ISO-8601 timestamps, and BCP-47 language overrides.
- `RenderOptions.Tagged` includes PDF structure tags for assistive technology. Tagging is off by default for plain PDF 1.7 and automatically enabled for `PdfA2a`, `PdfA3a`, and `PdfUa1`.

## Render limits

```csharp
using var engine = new BloodPdfEngine(maxMemoryBytes: 128L * 1024 * 1024);
var options = new RenderOptions { Timeout = TimeSpan.FromSeconds(5) };
var pdf = engine.Render(html, options, cancellationToken);
```

Both `Render` and `RenderDetailed` accept a final `CancellationToken`, with or without options.
The timeout defaults to 30 seconds and includes waiting for the engine and replaying assets.
Pass 1 to 2,147,483,647 milliseconds. Expiry raises `TimeoutException` and caller cancellation
raises `OperationCanceledException`. Managed work between Wasm calls can delay interruption.

The default limit is 512 MiB of Wasm linear memory per engine. Pass `maxMemoryBytes` with
the embedded module or with custom Wasm bytes to change it. Managed buffers and compiled
code are separate. A failed Wasm allocation raises `BloodPdfException`. After interruption
or a trap, the next render restores registered fonts and images in a fresh store.

## Links

- Live Studio: [ilyasakin.dev/bloodpdf](https://ilyasakin.dev/bloodpdf/) · [bloodpdf.bloodpkgs.org](https://bloodpdf.bloodpkgs.org/)
- ISO PDF Standards Guide (PDF/A-2, PDF/A-3 / Factur-X, PDF/UA-1): [docs/pdf-standards.md](https://github.com/ilyasakin/bloodpdf/blob/main/docs/pdf-standards.md)
- Source & Docs: [github.com/ilyasakin/bloodpdf](https://github.com/ilyasakin/bloodpdf)
- License: MIT © 2026 İlyas Akın

## Building the .NET package

The default build embeds both portable Wasm and a precompiled image for the build platform. On Linux, Windows and macOS, x64 builds target x86-64-v2 (SSE4.2), which every x64 server since about 2011 has, and need no AVX. Other architectures use the build host's CPU features. If the image is incompatible with the runtime, the SDK compiles the original Wasm once at first use.

Building the SDK project for a different runtime identifier (for example, `dotnet build -r win-x64` on Linux) skips the native build helper and embeds only portable Wasm. Pass `-p:PrecompileWasm=false` to build a portable-only package on any host.

Log `engine.IsPrecompiled` after construction to check which path ran. It is true only when Wasmtime loaded the embedded native image. It is false after fallback, in portable-only builds and for custom Wasm. Caller-supplied bytes and paths are always treated as Wasm.

Engines using the embedded renderer share the compiled module. Each engine has its own store, memory and registrations. For parallel throughput, use one long-lived engine per worker. Custom Wasm constructors continue to use independent runtimes.

The engine reuses its Wasm instance for ordinary renders. After a successful render it releases the store if guest memory exceeds the larger of 16 MiB and the size just before the instance's first render plus 10 MiB. Peak memory during rendering can exceed this threshold. A Wasm trap also releases the store and fails the current call. The next render or registration creates a fresh instance from the compiled module and restores registered fonts and images from private snapshots. Warm renders skip this step.

For server workloads, run `./scripts/build.sh --speed --wasm-only` from the repository root before `dotnet pack sdk/dotnet/BloodPdf -c Release -p:SpeedWasm=true`. This compiles the Wasm at optimization level 3 and uses Binaryen at the same level when available. It produces larger artifacts than the download-oriented `--release` build and leaves the JS and web copies unchanged.
