# `BloodPdf` — Zero-Import HTML/CSS-to-PDF Engine for .NET

The SDK targets `net6.0` and runs on .NET 6 through 11. It embeds `bloodpdf.wasm`, a WebAssembly HTML5 and CSS3 Paged Media to PDF 1.7 engine powered by Wasmtime.

- **0.9989 SSIM (Mean MAE 0.09) Chrome 159 1:1 visual parity** across 28 verification cases
- **Zero WebAssembly host imports** — the renderer has no network or filesystem access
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
- `engine.Render(html, options?, cancellationToken?)` — returns deterministic PDF 1.7 `byte[]`.
- `engine.RenderDetailed(html, options?, cancellationToken?)` — returns `RenderResult` (`Pdf`, `PageCount`, `RenderMs`, `Bytes`, `Warnings`).
- `engine.Render(html, new RenderOptions { Tagged = true })` includes PDF structure tags for assistive technology. Tagging is off by default and applies only to the current render. `RenderDetailed` accepts the same option.

## Timeouts, cancellation and parallel rendering

Each render has a 30-second limit by default, including time spent waiting for the engine. Supply a positive timeout of at least one millisecond to change it.

```csharp
static byte[] Print(BloodPdfEngine engine, string html, CancellationToken cancellationToken)
{
    var options = new RenderOptions { Timeout = TimeSpan.FromSeconds(5) };
    return engine.Render(html, options, cancellationToken);
}
```

An expired deadline throws `TimeoutException`. Caller cancellation throws `OperationCanceledException` with the supplied token. Both interrupt running Wasm at a Wasmtime epoch check. Timer scheduling and managed copies can delay the exception. After a trap the engine discards the store and restores its registered fonts and images on the next call. It keeps private copies of those assets until you clear them, reset the engine or dispose it.

Calls on one engine are serialized. For parallel throughput use a bounded queue and one long-lived engine per worker. Register the same shared fonts and images on each engine at startup and dispose each engine when its worker stops. Keep document-specific assets in the document or call `ClearImages()` before reusing a worker for a different request.

After a successful render, the engine releases the Wasm store if its linear memory exceeds the larger of 16 MiB and the size before the first render plus 10 MiB. The next call creates a fresh store and restores registrations from their snapshots. The compiled module stays loaded. This adds setup time to the next call after a large document.

Each engine limits Wasm linear memory to 512 MiB by default. To choose another limit, pass bytes to `new BloodPdfEngine(maxMemoryBytes: 128L * 1024 * 1024)`. Budget separately for managed inputs, asset copies, output buffers and Wasmtime overhead. Bound request sizes and worker count to fit available memory.

## Links

- Live Studio: [ilyasakin.dev/bloodpdf](https://ilyasakin.dev/bloodpdf/) · [bloodpdf.bloodpkgs.org](https://bloodpdf.bloodpkgs.org/)
- Source & Docs: [github.com/ilyasakin/bloodpdf](https://github.com/ilyasakin/bloodpdf)
- License: MIT © 2026 İlyas Akın

## Building the .NET package

The default build embeds both portable Wasm and a precompiled image for the build platform. On Linux, Windows and macOS, x64 builds target baseline x86-64 so they can run on older processors without AVX. Other architectures use the build host's CPU features. If the image is incompatible with the runtime, the SDK compiles the original Wasm once at first use. Pass `-p:PrecompileWasm=false` to build a portable-only package.

Log `engine.IsPrecompiled` after construction to check which path ran. It is true only when Wasmtime loaded the embedded native image. It is false after fallback, in portable-only builds and for custom Wasm. Caller-supplied bytes and paths are always treated as Wasm.

Engines using the embedded renderer share the compiled module. They have separate stores, memory limits, registrations and deadlines. Cancelling one worker signals the runtime, and each store checks its own cancellation token. Custom Wasm constructors continue to use independent runtimes.

For server workloads, run `./scripts/build.sh --speed` from the repository root before `dotnet pack sdk/dotnet/BloodPdf -c Release -p:SpeedWasm=true`. This compiles the Wasm at optimization level 3 and uses Binaryen at the same level when available. It produces larger artifacts than the download-oriented `--release` build and leaves the JS and web copies unchanged.
