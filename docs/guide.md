# `bloodpdf` Feature & CLI Guide

Deep-dive documentation for `bloodpdf`'s CLI options, Puppeteer/Playwright-compatible page headers & footers, print scaling, colour emoji, Presentation MathML, and performance tuning.

For **PDF/A-2**, **PDF/A-3 (Factur-X / ZUGFeRD / XRechnung)**, **PDF/UA-1**, and **WAI-ARIA 1.2 / Blink precedence**, see [`docs/pdf-standards.md`](pdf-standards.md).

---

## Table of Contents

1. [CLI Reference](#cli-reference)
2. [Headers & Footers on Every Page](#headers--footers-on-every-page)
3. [Print Scale (`--scale`)](#print-scale---scale)
4. [Colour Emoji (COLR v0 / CPAL & `ccmp`)](#colour-emoji-colr-v0--cpal--ccmp)
5. [Presentation MathML (`<math>`)](#presentation-mathml-math)
6. [Tagged PDFs](#tagged-pdfs)
7. [Performance & Memory Tuning](#performance--memory-tuning)

---

## CLI Reference

```sh
bloodpdf <input.html> -o <output.pdf> [OPTIONS]
bloodpdf --stdin -o <output.pdf> [OPTIONS]
```

| Flag | Argument / Syntax | Description |
|---|---|---|
| `-o`, `--output` | `<file.pdf>` or `-` | Output PDF path (`-` writes PDF bytes to stdout) |
| `--stdin` | — | Read HTML input from stdin |
| `--css` | `<file.css>` | Additional CSS stylesheet (repeatable) |
| `--header-template` | `<file.html>` | HTML printed in the top margin of every page |
| `--footer-template` | `<file.html>` | HTML printed in the bottom margin of every page |
| `--font` | `<[Family=]file.ttf>` | Register a TrueType (`.ttf`) or WOFF 1.0 font (repeatable). Without `Family=`, reads family/weight/style from the font's tables/filename |
| `--image` | `<[name=]file>` | Register a local image (PNG, JPEG, GIF, BMP, or SVG) for `<img src>` / CSS `url()` (repeatable, zero LFI — HTML never reads arbitrary disk paths) |
| `--page-size` | `A0`..`A6` \| `Letter` \| `Legal` \| `Tabloid` \| `Ledger` \| `W,H` | Page size (default: `A4` or CSS `@page size`; custom sizes like `100mm,50mm`, `4in,6in` accept `--margin` units) |
| `--prefer-css-page-size` | — | Let CSS `@page { size }` override `--page-size` (default) |
| `--no-prefer-css-page-size` | — | Ignore CSS `@page { size }` dimensions so `--page-size` wins (matching Chrome `preferCSSPageSize: false`) |
| `--scale` | `0.1`..`2.0` | Print scale factor matching Chrome `Page.printToPDF({ scale })` (default: `1.0`) |
| `--landscape` | — | Swap page width and height for landscape orientation |
| `--margin` | `<value>` | CSS margin shorthand, comma- or space-separated (e.g. `15mm`, `20mm,15mm`, `10mm,15mm,20mm,15mm`) |
| `--no-compress` | — | Disable Flate compression on PDF page content streams for maximum throughput |
| `--tagged` | — | Emit PDF structure tags (`/StructTreeRoot`) for assistive technology |
| `--pdf-standard` | `pdfa-2b`..`pdfa-3a`, `pdfua-1` | Target ISO archival or accessibility standard (see [`docs/pdf-standards.md`](pdf-standards.md)) |
| `--pdfa` | `2b` \| `2u` \| `2a` \| `3b` \| `3u` \| `3a` | Shorthand alias for `--pdf-standard pdfa-<level>` |
| `--attach` | `path[:name[:mime[:rel]]]` | Embed file attachment (`/EmbeddedFiles` + `/AF`, repeatable) |
| `--lang` | `<bcp47>` | Document language tag override (e.g. `en-US`, `de-DE`, `tr-TR`) |
| `--creation-date` | `<iso8601>` | Deterministic timestamp (`YYYY-MM-DDTHH:MM:SSZ` or `±HH:MM`; default `2026-01-01T00:00:00Z`) |
| `--json` | — | Emit JSON metrics `{"bytes", "pages", "render_ms"}` (to stderr when `-o -`) |
| `-V`, `--version` | — | Print version and exit |
| `-h`, `--help` | — | Print help and exit |

### Common CLI Recipes

```sh
# Pipe HTML from stdin, stream PDF to stdout, emit JSON telemetry to stderr
cat report.html | bloodpdf --stdin -o - \
  --css print.css --page-size Letter --landscape --margin 15mm --json > report.pdf

# Explicit font family alias and local PNG/SVG images (zero ambient disk reads)
bloodpdf invoice.html -o invoice.pdf \
  --font "Brand Sans=assets/MyFont-Regular.ttf" \
  --font "Brand Sans=assets/MyFont-Bold.ttf" \
  --image logo.svg \
  --image "hero.png=assets/hero-banner.png"
```

---

## Headers & Footers on Every Page

`headerTemplate` and `footerTemplate` accept HTML and print it inside the top and bottom margin of every page, following Puppeteer and Playwright semantics:

```js
const pdf = engine.render(html, {
  margin: { top: '30mm', bottom: '20mm', left: '15mm', right: '15mm' },
  headerTemplate: '<div style="font-size: 9pt; width: 100%; padding: 0 15mm">Quarterly Report</div>',
  footerTemplate: `<div style="font-size: 9pt; width: 100%; text-align: center">
    Page <span class="pageNumber"></span> of <span class="totalPages"></span>
  </div>`,
});
```

- **Dynamic classes:** Elements with class `pageNumber`, `totalPages`, or `title` are populated automatically for each page. `date` and `url` retain whatever text the template provides so PDF output remains 100% deterministic.
- **Initial font size & isolation:** Matching Chromium, template text starts at `1px` — always set an explicit `font-size`. Both templates share an isolated document and do not inherit the main page's stylesheets.
- **Margins:** Reserve space with `margin.top` / `margin.bottom` (or CSS `@page { margin: ... }`). Omitted templates render nothing.
- **All runtimes:** `--header-template` / `--footer-template` (CLI paths to `.html` files), `headerTemplate` / `footerTemplate` (JS/TS), `header_template` / `footer_template` (Python), `HeaderTemplate` / `FooterTemplate` (.NET).
- **Pure CSS alternative:** For text-only running headers/footers, standard CSS Paged Media `@page` margin boxes (`@top-left`, `@bottom-center`, etc.) with `counter(page)` and `counter(pages)` are also supported.

---

## Print Scale (`--scale`)

Scale layout and rendering uniformly between **`0.1` and `2.0`** (default `1.0`), matching Chrome's `Page.printToPDF({ scale })` pixel-for-pixel:

- **CLI:** `--scale 0.85`
- **JavaScript / TypeScript:** `engine.render(html, { scale: 0.85 })`
- **Python:** `engine.render(html, scale=0.85)`
- **.NET:** `engine.Render(html, new RenderOptions { Scale = 0.85 })`

CSS `@page` dimensions remain in physical paper coordinates while the CSS viewport scales inversely (`paper / scale`), matching Chromium's print pipeline.

---

## CSS Paged Media & GCPM Level 3

Standard W3C CSS Paged Media & Generated Content for Paged Media (GCPM Level 3) rules work out of the box with zero flags — documents that do not use these rules stay byte-for-byte identical to Chromium:

- **Footnotes (`float: footnote`):**
  - `@page { @footnote { border-top: 0.5pt solid #888; padding-top: 4pt; margin-top: 8pt; max-height: 40%; } }`
  - `::footnote-call` (default superscript `counter(footnote)`) and `::footnote-marker` (default `counter(footnote) ". "`)
  - `@page { counter-reset: footnote; }` for per-page numbering, `footnote-display: block | inline | compact`, `footnote-policy: auto | line | block`, automatic bottom-area shrinking and page-overflow convergence, plus PDF/UA-1 `/Note` tagging.
- **Running Elements (`position: running(name)` & `content: element(name)`):**
  - Move rich HTML headers/footers out of normal flow with `position: running(hdr)` and paint them inside any `@page` margin box via `content: element(hdr, first | start | last | first-except)` (alongside `string-set` / `string()`).
- **Cross-References & Leaders (Automatic Table of Contents):**
  - `target-counter(attr(href), page[, style])`, `target-counters(attr(href), section, ".")`, `target-text(attr(href)[, content | before | after | first-letter])`, and right-aligned grid `leader(dotted | solid | space | "string")`.
- **CSS Bookmarks & `@page :nth(An+B)`:**
  - `bookmark-level: none | <integer>`, `bookmark-label`, and `bookmark-state: open | closed` (negative `/Count` in PDF `/Outlines`), plus `@page :nth(2n+1)` / `@page :nth(2)` page selectors.

---

## Colour Emoji (COLR v0 / CPAL & `ccmp`)

Register a TrueType font containing `COLR` v0 and `CPAL` tables **after** your normal text and monochrome fallback fonts (for example, `--font "Emoji=emoji.ttf"` on the CLI). No colour emoji font is bundled; verify the font's redistribution and artwork license before shipping it.

- **Supplementary pictographs (`U+1F000`–`U+1FAFF`):** The renderer paints colour layers from the colour face while preserving original glyph advances and searchable Unicode text.
- **Variation selectors:** `U+FE0F` requests colour presentation for symbols such as `❤️`; plain `❤` and `✓` stay in the active text face.
- **Palette & fallback:** Uses the first palette (`CPAL` palette 0) and simple TrueType outlines. If a layer cannot be decoded, rendering falls back cleanly to the base glyph. Keep a monochrome fallback font registered for unsupported glyphs. Bitmap-only colour fonts (`CBDT`/`sbix`) and `COLR` v1 paints are unsupported.
- **OpenType `ccmp` sequences:** Inline text supports direct `ccmp` ligatures for keycaps, skin-tone modifiers, regional indicator flags, and ZWJ sequences (`1️⃣`, `👍🏽`, `🇸🇪`, `👨‍👩‍👧`). Each composed glyph occupies one advance and preserves the original Unicode sequence in PDF `ActualText`. Without a matching ligature, flags and joined pictographs appear as separate symbols; uncombined skin-tone modifiers and enclosing keycap marks are omitted visually.

---

## Presentation MathML (`<math>`)

Use `<math>` inline or `<math display="block">` for centered display equations. Tokens stay crisp selectable PDF text, while fraction bars and radicals render as native vectors. Register a math TrueType font (such as STIX Two Math) and target `math` via CSS:

```html
<style>math { font-family: "STIX Two Math"; font-size: 16pt }</style>
<p>Let <math><msub><mi>x</mi><mn>1</mn></msub></math> be the first sample.</p>
<math display="block">
  <mi>r</mi><mo>=</mo>
  <msqrt><mfrac><mi>a</mi><mi>b</mi></mfrac></msqrt>
</math>
```

- **Supported elements:** `mrow`, `mi`, `mn`, `mo`, `mtext`, `mfrac`, `msqrt`, `mroot`, `msub`, `msup`, `msubsup`, `munder`, `mover`, `munderover`, and `semantics` (renders its first presentation child and skips annotations).
- **Italic identifiers & empty tokens:** Single ASCII letters in `<mi>` select mathematical italic glyphs when available unless `mathvariant="normal"` is specified. Empty tokens and self-closing elements (e.g. `<msup><mrow/><mn>2</mn></msup>`) are supported.
- **Sizing & accessibility:** The outer `<math>` element honors `hidden` and CSS `width`/`height` (shrinking to fit smaller boxes and centering in larger ones). In tagged / PDF/UA-1 mode, `<math>` emits `/Formula` with `/Alt` derived via Blink AccName precedence (`aria-labelledby` > `aria-label` > `alttext` > expression text).
- **Out of scope & safety limits:** Child styles, matrices, stretchy delimiters, and TeX parsing are outside this subset. Unsupported elements, invalid arities, or over-budget formulas render `[MathML?]` and emit a warning (CLI prints the first MathML warning to stderr). Safety budgets per formula: max **24** nesting levels, **1,024** visited nodes, **16 KiB** total text, and **4 KiB** per token.

---

## Tagged PDFs

Enable `--tagged` (CLI), `{ tagged: true }` (JS/TS), `tagged=True` (Python), or `new RenderOptions { Tagged = true }` (.NET). Tagging is off by default for plain PDF 1.7 and **automatically enabled** for `pdfa-2a`, `pdfa-3a`, and `pdfua-1`.

- Preserves HTML reading order independently of CSS visual paint order (including streamed multi-page tables).
- Marks page margins, fixed `<header>`/`<footer>` (`banner`/`contentinfo`), repeated `<thead>`/`<tfoot>` groups, decorative images (`alt=""`), and decorative graphics as `/Artifact`.
- Supports full Chromium Blink-aligned WAI-ARIA 1.2 & AccName 1.2 semantics — see [`docs/pdf-standards.md`](pdf-standards.md) for the complete mapping table and PDF/UA-1 compliance checklist.

---

## Performance & Memory Tuning

- **Reuse the engine handle:** Register fonts (`registerFont`) and shared images (`registerImage`) **once** on a long-lived `Engine` instance so subsequent renders pay zero font parsing or PNG/JPEG re-encoding cost.
- **Uncompressed fast path:** Pass `--no-compress` (CLI) or `{ compress: false }` (JS/TS) when raw rendering speed matters more than PDF file size (~1.2–1.9× faster on 50–100+ page documents).
- **Memory caps:** Pass `maxMemoryBytes` to `createEngine({ maxMemoryBytes })` (JS/TS) or `new BloodPdfEngine(maxMemoryBytes: ...)` (.NET) to bound Wasm linear memory for untrusted multi-tenant workloads; exceeded budgets raise `BloodPdfError` / `BloodPdfException` and recover cleanly on the next render.
- **High-throughput .NET server builds:** Run `./scripts/build.sh --speed --wasm-only` before `dotnet pack sdk/dotnet/BloodPdf -c Release -p:SpeedWasm=true` for `-O3` Wasm builds.
