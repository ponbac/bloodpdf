# Updating the fork

This branch is upstream 1.7.0 (`1298547`) and the branches of these open pull
requests:

| Pull request | What it adds |
| --- | --- |
| [#132](https://github.com/ilyasakin/bloodpdf/pull/132) | Rounded borders drawn as strokes |
| [#140](https://github.com/ilyasakin/bloodpdf/pull/140) | Page breaks at the end of a page as in Chromium |
| [#144](https://github.com/ilyasakin/bloodpdf/pull/144) | One faster scan for features that prevent streaming |
| [#152](https://github.com/ilyasakin/bloodpdf/pull/152) | Enough Wasm stack for deeply nested layouts |
| [#153](https://github.com/ilyasakin/bloodpdf/pull/153) | Margins inside a column item count in its height |
| [#154](https://github.com/ilyasakin/bloodpdf/pull/154) | Measurements of elements (`measure`) |
| [#155](https://github.com/ilyasakin/bloodpdf/pull/155) | Grid rows and items when content overflows |
| [#156](https://github.com/ilyasakin/bloodpdf/pull/156) | `flex: 1` in a column without a height |
| [#157](https://github.com/ilyasakin/bloodpdf/pull/157) | Images, `var()`, `<switch>` and missing `viewBox` in SVG images |
| [#163](https://github.com/ilyasakin/bloodpdf/pull/163) | User-space, skewed and rotated SVG gradients, and gradients on strokes |
| [#164](https://github.com/ilyasakin/bloodpdf/pull/164) | Boxes thinner than a pixel clip their content |
| [#165](https://github.com/ilyasakin/bloodpdf/pull/165) | Warnings for SVG effects and content that are not drawn |
| [#166](https://github.com/ilyasakin/bloodpdf/pull/166) | Warnings for image formats that are not supported |
| [#167](https://github.com/ilyasakin/bloodpdf/pull/167) | Alpha masks set in a style, and masks on text |
| [#168](https://github.com/ilyasakin/bloodpdf/pull/168) | Gradients and patterns on SVG text |
| [#169](https://github.com/ilyasakin/bloodpdf/pull/169) | Patterns in deeply nested SVG shapes |
| [#262](https://github.com/ilyasakin/bloodpdf/pull/262) | Font longhands after a `font` with an unusable variable |
| [#274](https://github.com/ilyasakin/bloodpdf/pull/274) | Gradient text in PDFium instead of a bar |
| [#275](https://github.com/ilyasakin/bloodpdf/pull/275) | `initial`, `inherit` and `unset` in custom properties |
| [ponbac#1](https://github.com/ponbac/bloodpdf/pull/1) | Faster small documents; its build setting and `var()` change are upstream as [#272](https://github.com/ilyasakin/bloodpdf/pull/272) and [#273](https://github.com/ilyasakin/bloodpdf/pull/273) |

There is nothing else: apart from this file, the tree is upstream with those
branches merged. Fixes go upstream as pull requests first and are carried here
only until they land.

1. Fetch `upstream` and `origin`. Merge `upstream/main` and the pull request
   branches that are still open into an update branch made from
   `upstream/main`. Where upstream landed a fix in another form, take upstream's.
2. Merge that tree into the fork without its old patches:
   `git merge --no-commit -s ours <update>`, `git read-tree -u --reset <update>`
   and `git checkout HEAD -- FORK.md`. `git diff <update>` must then list only
   `FORK.md`. Update the table above.
3. Run `blood check`, `blood test`, `blood lint`, `./scripts/build.sh --release`,
   `node sdk/js/test.mjs`, `node scripts/test-e2e.mjs`, the Python SDK tests,
   `dotnet test sdk/dotnet/BloodPdf.sln -c Release` and
   `node scripts/chrome-parity.mjs`. Verify zero host imports and no unsafe code.
4. Run `./scripts/build.sh --speed --wasm-only` on x86-64. Pack with
   `dotnet pack sdk/dotnet/BloodPdf -c Release -p:SpeedWasm=true -p:PackageVersion=<version>`.
   Use the upstream version plus a local commit suffix and record the SHA-256.
   For the JS package, copy `sdk/js` to an empty folder, add
   `dist/bloodpdf-speed.wasm` as `bloodpdf.wasm`, and run
   `npm version <version> --no-git-tag-version` and `npm pack` there.
5. Run the private document check on the package. It compares every fixture with
   Chromium and with the previous package, and every update must pass it. Look
   at the pages of everything it flags. Accept the new package as the baseline
   only after the fork has moved. Keep inputs and outputs private.
6. Check images, barcodes, extraction, tag trees, timeouts, cancellation and
   parallel recovery. Benchmark tagged prints with raster images registered
   before each render and cleared afterwards. Include documents of 25 to 200
   pages or more, where time must grow in line with length. Measure the
   precompiled x86-64-v2 image, as V8 or a host-CPU build hides some costs.
   Check cold and warm output bytes, throughput and memory with one, two and
   four workers.
7. Fast-forward the fork branch once verified. Never rewrite a published tip.
