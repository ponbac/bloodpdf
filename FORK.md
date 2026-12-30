# Updating the fork

This branch starts at upstream `edbdaf6` (1.4.0). Six independent patches cover
SVG and margin text ligatures, percentage image minimum widths, tagged colour
glyphs, .NET cancellation and memory limits, anchors in fragmented grids
and flex rows, and reuse of registered images after clearing their names.
The `perf` commits after them speed up long documents without changing a byte
of output: single-pass column flex, shared styles despite pseudo-element resets
and inline styles, line breaking over indices, reused page styles, cheaper text
shaping, compression and image decoding, and an x86-64-v2 native image.
Upstream owns the rest, including Wasm store recycling.

1. Fetch `upstream` and `origin`. Start an update branch from the current fork
   tip and merge `upstream/main`. Prefer the upstream implementation of landed
   fixes. Review `git diff upstream/main...HEAD` and check for missing tests.
2. Run `blood check`, `blood test`, `blood lint`, `./scripts/build.sh --release`,
   `node sdk/js/test.mjs`, `node scripts/test-e2e.mjs`, the Python SDK tests,
   `dotnet test sdk/dotnet/BloodPdf.sln -c Release` and
   `node scripts/chrome-parity.mjs`. Verify zero host imports and no unsafe code.
3. Run `./scripts/build.sh --speed --wasm-only` on x86-64. Pack with
   `dotnet pack sdk/dotnet/BloodPdf -c Release -p:SpeedWasm=true -p:PackageVersion=<version>`.
   Use the upstream version plus a local commit suffix and record the SHA-256.
4. Compare the package with Chromium and the previous package on private
   fixtures. Check page breaks, glyph positions, images, barcodes, extraction,
   tag trees and parallel recovery. Benchmark tagged prints with raster images
   registered before each render and cleared afterwards. Include documents of
   25 to 200 pages or more, where time must grow in line with length. Measure
   the precompiled x86-64-v2 image, as V8 or a host-CPU build hides some costs.
   Check cold and warm
   output bytes, throughput and memory with one, two and four workers.
   Keep inputs and outputs private.
   Fast-forward the fork branch once verified. Never rewrite a published tip.
