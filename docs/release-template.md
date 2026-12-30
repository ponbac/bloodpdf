# `bloodpdf` Release Notes Standard

Every GitHub Release for `bloodpdf` follows this exact structure so users can scan breaking changes, highlights, bug fixes, artifacts, contributor credits, and upgrade commands in under 30 seconds.

## Rules

1. **Title:** Always exact `bloodpdf vX.Y.Z` (never append subtitles that truncate in GitHub's release list).
2. **No duplicate H2 heading:** GitHub renders the release title as `<h1>`; open directly with a crisp 1–2 sentence lead summary.
3. **Fixed section order** (omit any empty section, never rename headings):
   - `### Breaking Changes` *(only if applicable — always first, with `> [!IMPORTANT]` callout and Before/After snippet)*
   - `### Highlights` *(major new features, optionally with a compact 3–5 line usage snippet)*
   - `### Bug Fixes` *(grouped cleanly by subsystem, inline `(#NN)` and `(thanks @handle)`)*
   - `### Performance & Artifacts` *(compact Wasm/CLI size & key performance metrics)*
   - `### Contributors` *(community PR/issue authors with `@handle` and `#NN`)*
   - `### Verification` *(uniform test, parity, and compliance counts)*
   - `### Install / Upgrade` *(fixed 4-line copy-pasteable install block)*
   - `**Full Changelog**: https://github.com/ilyasakin/bloodpdf/compare/vPREV...vX.Y.Z`
4. **Typography:** Clean, emoji-free engineering headings matching `README.md`.

## Canonical Template

```markdown
One-to-two sentence executive summary of what this release delivers.

### Breaking Changes

> [!IMPORTANT]
> Describe any incompatible change and exact migration steps here.

### Highlights

- **Feature Name (#NN):** Concise developer-facing impact and API/CLI surface.

### Bug Fixes

- **CSS / Layout:** Concise fix description (#NN).
- **Tables / Pagination:** Concise fix description (#NN, thanks @contributor).

### Performance & Artifacts

- **`bloodpdf.wasm`:** `X.X KiB` raw / `X.X KiB` Brotli-11 (`0` host imports, `caps: []`, zero `unsafe`).

### Contributors

- **@handle** (#NN): Brief summary of contribution.

### Verification

- `N/N` Blood tests (`0` lint) · `N/N` JS/TS · `N/N` Python · `N/N` .NET · `N/N` Chrome 159 parity (`0.99XX` mean SSIM) · veraPDF 1.30.0 `7/7` profiles (`0` failed rules).

### Install / Upgrade

```sh
npm i bloodpdf@latest
pip install -U bloodpdf
dotnet add package BloodPdf
brew upgrade ilyasakin/tap/bloodpdf
```

**Full Changelog**: https://github.com/ilyasakin/bloodpdf/compare/vPREV...vX.Y.Z
```
