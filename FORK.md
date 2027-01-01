# Updating the fork

This branch is upstream `main` at `3ee1138` (1.8.2) and the
branches of these open pull requests:

| Pull request | What it adds |
| --- | --- |
| [#165](https://github.com/ilyasakin/bloodpdf/pull/165) | Warnings for SVG effects and content that are not drawn; planned upstream for 2.0 |
| [#321](https://github.com/ilyasakin/bloodpdf/pull/321) | Text after long tables, rows of their later row groups, and counters in them |
| [#325](https://github.com/ilyasakin/bloodpdf/pull/325) | Sizes of stretched `calc-size()` items, layered photos and reset `min()` widths |
| [#326](https://github.com/ilyasakin/bloodpdf/pull/326) | Table rows that stay whole when a page break is at the edge of a cell |
| [#331](https://github.com/ilyasakin/bloodpdf/pull/331) | Thin dashed SVG lines that take less time and space |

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
   The release build has to stay below upstream's limit of 2,000,000 bytes, which
   `test-e2e.mjs` checks. The fork's packages use the speed build, which has no
   limit.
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
