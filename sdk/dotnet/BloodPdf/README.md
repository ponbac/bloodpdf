# `BloodPdf` — Zero-Import HTML/CSS-to-PDF Engine for .NET

Idiomatic .NET SDK (`net6.0+`, compatible with .NET 6/7/8/9/10) embedding `bloodpdf.wasm` — a pure-Blood (`caps: []`, zero `unsafe`), **0-host-import** WebAssembly HTML5 + CSS3 Paged Media to PDF 1.7 engine powered by Wasmtime.

- **0.9989 SSIM (Mean MAE 0.09) Chrome 159 1:1 visual parity** across 28 verification cases
- **SSRF-impossible by construction**: `bloodpdf.wasm` has **0 WebAssembly host imports** — zero network, zero filesystem, safe for untrusted HTML
- **100% byte-for-byte deterministic** — identical SHA-256 across .NET, Node.js, Python, Browser Wasm, and Native CLI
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

## API Overview

- `new BloodPdfEngine()` — loads the embedded zero-import `bloodpdf.wasm` into Wasmtime (asserts 0 host imports).
- `engine.RegisterFont(family, ttfData, weight = 400, italic = false)` — persistently registers a TrueType (`.ttf`) font.
- `engine.ClearFonts()` / `engine.Reset()` / `engine.Dispose()` — manage registered fonts and native Wasmtime resources.
- `engine.Render(html, options?)` — returns deterministic PDF 1.7 `byte[]`.
- `engine.RenderDetailed(html, options?)` — returns `RenderResult` (`Pdf`, `PageCount`, `RenderMs`, `Bytes`, `Warnings`).
- `engine.Render(html, new RenderOptions { Tagged = true })` includes PDF structure tags for assistive technology. Tagging is off by default and applies only to the current render. `RenderDetailed` accepts the same option.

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
- Source & Docs: [github.com/ilyasakin/bloodpdf](https://github.com/ilyasakin/bloodpdf)
- License: MIT © 2026 İlyas Akın

## Building the .NET package

The default build embeds both portable Wasm and a precompiled image for the build platform. On Linux, Windows and macOS, x64 builds target x86-64-v2 (SSE4.2), which every x64 server since about 2011 has, and need no AVX. Other architectures use the build host's CPU features. If the image is incompatible with the runtime, the SDK compiles the original Wasm once at first use.

Building the SDK project for a different runtime identifier (for example, `dotnet build -r win-x64` on Linux) skips the native build helper and embeds only portable Wasm. Pass `-p:PrecompileWasm=false` to build a portable-only package on any host.

Log `engine.IsPrecompiled` after construction to check which path ran. It is true only when Wasmtime loaded the embedded native image. It is false after fallback, in portable-only builds and for custom Wasm. Caller-supplied bytes and paths are always treated as Wasm.

Engines using the embedded renderer share the compiled module. Each engine has its own store, memory and registrations. For parallel throughput, use one long-lived engine per worker. Custom Wasm constructors continue to use independent runtimes.

The engine reuses its Wasm instance for ordinary renders. After a successful render it releases the store if guest memory exceeds the larger of 16 MiB and the size just before the instance's first render plus 10 MiB. Peak memory during rendering can exceed this threshold. A Wasm trap also releases the store and fails the current call. The next render or registration creates a fresh instance from the compiled module and restores registered fonts and images from private snapshots. Warm renders skip this step.

For server workloads, run `./scripts/build.sh --speed --wasm-only` from the repository root before `dotnet pack sdk/dotnet/BloodPdf -c Release -p:SpeedWasm=true`. This compiles the Wasm at optimization level 3 and uses Binaryen at the same level when available. It produces larger artifacts than the download-oriented `--release` build and leaves the JS and web copies unchanged.
