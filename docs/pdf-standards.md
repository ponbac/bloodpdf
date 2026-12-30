# ISO PDF Standards: PDF/A-2, PDF/A-3 (Factur-X / ZUGFeRD / XRechnung), and PDF/UA-1

`bloodpdf` implements **ISO 19005-2 (PDF/A-2)**, **ISO 19005-3 (PDF/A-3)**, and **ISO 14289-1 (PDF/UA-1)** directly in its pure-Blood (`caps: []`, zero `unsafe`, zero WebAssembly host imports) rendering engine. Every generated file is **100% byte-for-byte deterministic** across the Native CLI, WebAssembly (Browser / Node.js / Cloudflare Workers / Deno / Bun), Python SDK, and .NET SDK, and is verified against the official **veraPDF 1.30.0** compliance validator with **zero failed rules** across all 7 profiles.

---

## Table of Contents

1. [Supported Profiles](#supported-profiles)
2. [Quick Start (CLI, JS/TS, Python, .NET)](#quick-start)
3. [E-Invoicing: Factur-X 1.0, ZUGFeRD 2.x & XRechnung (PDF/A-3)](#e-invoicing-factur-x-10-zugferd-2x--xrechnung-pdfa-3)
4. [PDF/UA-1 & Accessible HTML Philosophy](#pdfua-1--accessible-html-philosophy)
5. [HTML5, WAI-ARIA 1.2 & AccName 1.2 Mapping (Blink Precedence)](#html5-wai-aria-12--accname-12-mapping-blink-precedence)
6. [Fonts, Color Management, Dates & Determinism](#fonts-color-management-dates--determinism)
7. [Verifying Compliance with veraPDF & `pdfdetach`](#verifying-compliance-with-verapdf--pdfdetach)
8. [Diagnostic Warnings Reference](#diagnostic-warnings-reference)

---

## Supported Profiles

| Profile | ISO Standard | CLI `--pdf-standard` | JS / Python | .NET `PdfStandard` | Embedded Fonts | Full `/ToUnicode` | Structure Tags (`/StructTreeRoot`) | Arbitrary Attachments (`/AF`) | Typical Use Case |
|---|---|---|---|---|---|---|---|---|---|
| **PDF/A-2b** | ISO 19005-2 Level B | `pdfa-2b` (`--pdfa 2b`) | `'pdfa-2b'` | `PdfStandard.PdfA2b` | Required | — | Optional | Forbidden | Long-term visual archiving (contracts, receipts, certificates) |
| **PDF/A-2u** | ISO 19005-2 Level U | `pdfa-2u` (`--pdfa 2u`) | `'pdfa-2u'` | `PdfStandard.PdfA2u` | Required | Required | Optional | Forbidden | Long-term archiving with guaranteed Unicode search & copy/paste |
| **PDF/A-2a** | ISO 19005-2 Level A | `pdfa-2a` (`--pdfa 2a`) | `'pdfa-2a'` | `PdfStandard.PdfA2a` | Required | Required | Automatic | Forbidden | Accessible long-term archiving (government & regulated sectors) |
| **PDF/A-3b** | ISO 19005-3 Level B | `pdfa-3b` (`--pdfa 3b`) | `'pdfa-3b'` | `PdfStandard.PdfA3b` | Required | — | Optional | **Allowed** | Archival PDFs carrying XML / JSON / CSV / raw data attachments |
| **PDF/A-3u** | ISO 19005-3 Level U | `pdfa-3u` (`--pdfa 3u`) | `'pdfa-3u'` | `PdfStandard.PdfA3u` | Required | Required | Optional | **Allowed** | Hybrid e-invoices (**Factur-X / ZUGFeRD / XRechnung**) with Unicode |
| **PDF/A-3a** | ISO 19005-3 Level A | `pdfa-3a` (`--pdfa 3a`) | `'pdfa-3a'` | `PdfStandard.PdfA3a` | Required | Required | Automatic | **Allowed** | Accessible hybrid e-invoices (Factur-X/ZUGFeRD + full tagging) |
| **PDF/UA-1** | ISO 14289-1 | `pdfua-1` | `'pdfua-1'` | `PdfStandard.PdfUa1` | Required | Required | Automatic | Allowed | Universal accessibility (EAA, ADA, Section 508, WCAG / screen readers) |

> **Accepted aliases (case-insensitive):** `pdfa-2b`, `pdf/a-2b`, `pdfa2b`, `2b` (likewise for `2u`, `2a`, `3b`, `3u`, `3a`), and `pdfua-1`, `pdf/ua-1`, `pdfua1`, `ua1`, `ua-1`.

> **Important — Font Registration:** Every ISO profile above requires **100% embedded fonts** (unembedded PDF Standard-14 fonts like built-in Helvetica or Times are forbidden by ISO 19005-2 §6.2.11.4.1 and ISO 14289-1 §7.21.4.1). Always register at least one TrueType (`.ttf`) or WOFF 1.0 font via `--font` / `registerFont`.

---

## Quick Start

### Native CLI

```sh
# 1. PDF/A-2u archival contract with deterministic UTC timestamp
bloodpdf contract.html -o contract.pdf \
  --pdf-standard pdfa-2u \
  --font web/fonts/IBMPlexSans-Regular.ttf \
  --font web/fonts/IBMPlexSans-Bold.ttf \
  --creation-date 2026-06-15T10:30:00Z

# 2. PDF/A-3b hybrid e-invoice (Factur-X / ZUGFeRD)
bloodpdf invoice.html -o invoice-facturx.pdf \
  --pdfa 3b \
  --font web/fonts/IBMPlexSans-Regular.ttf \
  --font web/fonts/IBMPlexSans-Bold.ttf \
  --attach factur-x.xml:factur-x.xml:text/xml:alternative \
  --creation-date 2026-06-15T10:30:00+02:00

# 3. PDF/UA-1 universally accessible document
bloodpdf report.html -o report-ua.pdf \
  --pdf-standard pdfua-1 \
  --lang en-US \
  --font web/fonts/IBMPlexSans-Regular.ttf \
  --font web/fonts/IBMPlexSans-Bold.ttf
```

**CLI flag reference:**

| Flag | Syntax / Values | Default |
|---|---|---|
| `--pdf-standard <profile>` | `pdfa-2b`, `pdfa-2u`, `pdfa-2a`, `pdfa-3b`, `pdfa-3u`, `pdfa-3a`, `pdfua-1` | Standard PDF 1.7 |
| `--pdfa <level>` | Shorthand alias for `2b`, `2u`, `2a`, `3b`, `3u`, `3a` | — |
| `--attach <spec>` | `path[:name[:mime[:relationship]]]` (repeatable) | — |
| `--lang <tag>` | BCP-47 document language override (e.g. `en-US`, `de-DE`, `tr-TR`) | `<html lang="...">` |
| `--creation-date <iso>` | ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SSZ` or `±HH:MM`) | `2026-01-01T00:00:00Z` |
| `--tagged` | Emit PDF structure tree (implied by `pdfa-2a`, `pdfa-3a`, `pdfua-1`) | `false` |

### JavaScript / TypeScript (`bloodpdf`)

```js
import { readFileSync, writeFileSync } from 'node:fs';
import { createEngine } from 'bloodpdf';

const engine = await createEngine();
engine.registerFont({
  family: 'IBM Plex Sans',
  weight: 400,
  data: readFileSync('./IBMPlexSans-Regular.ttf'),
});
engine.registerFont({
  family: 'IBM Plex Sans',
  weight: 700,
  data: readFileSync('./IBMPlexSans-Bold.ttf'),
});

const { pdf, warnings } = engine.renderDetailed(invoiceHtml, {
  pageSize: 'A4',
  margin: '15mm',
  pdfStandard: 'pdfa-3a',
  lang: 'de-DE',
  creationDate: '2026-06-15T10:30:00+02:00',
  attachments: [
    {
      name: 'factur-x.xml',
      data: readFileSync('./factur-x.xml'),
      mimeType: 'text/xml',
      description: 'Factur-X / ZUGFeRD EN 16931 invoice XML',
      relationship: 'alternative',
    },
  ],
});

if (warnings.length > 0) console.warn('Compliance warnings:', warnings);
writeFileSync('invoice-zugferd.pdf', pdf);
engine.dispose();
```

You can also register persistent attachments across renders with `engine.registerAttachment(attachment)` and clear them with `engine.clearAttachments()`.

### Python (`bloodpdf`)

```python
from pathlib import Path
import bloodpdf

with bloodpdf.Engine() as engine:
    engine.register_font("IBM Plex Sans", Path("IBMPlexSans-Regular.ttf").read_bytes(), weight=400)
    engine.register_font("IBM Plex Sans", Path("IBMPlexSans-Bold.ttf").read_bytes(), weight=700)

    result = engine.render_detailed(
        invoice_html,
        page_size="A4",
        margin="15mm",
        pdf_standard="pdfa-3a",
        lang="de-DE",
        creation_date="2026-06-15T10:30:00+02:00",
        attachments=[
            bloodpdf.PdfAttachment(
                name="factur-x.xml",
                data=Path("factur-x.xml").read_bytes(),
                mime_type="text/xml",
                description="Factur-X / ZUGFeRD EN 16931 invoice XML",
                relationship="alternative",
            )
        ],
    )
    if result.warnings:
        print("Compliance warnings:", result.warnings)
    Path("invoice-zugferd.pdf").write_bytes(result.pdf)
```

Persistent attachment helpers are available as `engine.register_attachment(...)` and `engine.clear_attachments()`.

### .NET / C# (`BloodPdf`)

```csharp
using BloodPdf;

using var engine = new BloodPdfEngine();
engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes("IBMPlexSans-Regular.ttf"), weight: 400);
engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes("IBMPlexSans-Bold.ttf"), weight: 700);

var result = engine.RenderDetailed(
    invoiceHtml,
    new RenderOptions
    {
        PageSize = PageSize.A4,
        Margin = "15mm",
        PdfStandard = PdfStandard.PdfA3a,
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

if (result.Warnings.Count > 0)
    Console.WriteLine(string.Join("\n", result.Warnings));
File.WriteAllBytes("invoice-zugferd.pdf", result.Pdf);
```

Persistent attachment helpers are available as `engine.RegisterAttachment(...)` and `engine.ClearAttachments()`.

---

## E-Invoicing: Factur-X 1.0, ZUGFeRD 2.x & XRechnung (PDF/A-3)

European electronic invoicing standards (**Factur-X 1.0** in France, **ZUGFeRD 2.x** and **XRechnung** in Germany, conforming to **EN 16931**) mandate a hybrid PDF/A-3 container that embeds a structured UN/CEFACT Cross-Industry Invoice (CII) XML file alongside the visual invoice and declares the **FNFE-MPE / FeRD Factur-X PDF/A XMP Extension Schema**.

### What `bloodpdf` Emits Automatically

When rendering with any PDF/A-3 profile (`pdfa-3b`, `pdfa-3u`, `pdfa-3a`) and attaching an invoice XML file (`factur-x.xml`, `zugferd-invoice.xml`, `xrechnung.xml`, or any XML containing `CrossIndustryInvoice`):

1. **Embedded File Stream (`/EmbeddedFile`):** Emits `/Type /EmbeddedFile`, `/Subtype /text#2Fxml` (proper PDF name escaping for MIME types), and `/Params << /Size ... /CreationDate ... /ModDate ... /CheckSum <md5> >>` using a deterministic pure-Blood RFC 1321 MD5 checksum.
2. **File Specification (`/Filespec`):** Emits `/F` (ASCII), `/UF` (UTF-16BE Unicode filename), `/Desc`, `/AFRelationship`, and `/EF << /F ... /UF ... >>`.
3. **Catalog Associated Files (`/AF`) & Sorted Name Tree (`/Names /EmbeddedFiles`):** Links every `/Filespec` into both the catalog `/AF [...]` array and a lexicographically sorted `/EmbeddedFiles` Name Tree.
4. **Automatic Factur-X / ZUGFeRD XMP Extension Schema:** Automatically declares the official `pdfaExtension:schemas` block for `urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#` (`prefix: fx`) along with:
   - `<fx:DocumentType>INVOICE</fx:DocumentType>`
   - `<fx:DocumentFileName>...</fx:DocumentFileName>` (matches the attached filename verbatim)
   - `<fx:Version>1.0</fx:Version>`
   - `<fx:ConformanceLevel>...</fx:ConformanceLevel>` — **automatically detected** from the XML's `<ram:GuidelineSpecifiedDocumentContextParameter>` URN:

| Guideline URN Pattern | Emitted `<fx:ConformanceLevel>` |
|---|---|
| `...xrechnung...` | `XRECHNUNG` |
| `...:minimum` | `MINIMUM` |
| `...:basicwl` | `BASIC WL` |
| `...:basic` | `BASIC` |
| `...:extended` | `EXTENDED` |
| `...en16931...` or `...:comfort` (default) | `EN 16931` |

### Associated File Relationships (`/AFRelationship`)

| Value (CLI / JS / Python) | .NET Enum | PDF Name | Recommended Use |
|---|---|---|---|
| `data` *(default)* | `AfRelationship.Data` | `/Data` | Machine-readable data (JSON, CSV, Factur-X `MINIMUM` / `BASIC WL`) |
| `alternative` | `AfRelationship.Alternative` | `/Alternative` | Equivalent representation (Factur-X / ZUGFeRD `BASIC`, `EN 16931`, `EXTENDED`, `XRECHNUNG`) |
| `source` | `AfRelationship.Source` | `/Source` | Original source file from which the PDF was rendered |
| `supplement` | `AfRelationship.Supplement` | `/Supplement` | Supporting documents or appendices |
| `unspecified` | `AfRelationship.Unspecified` | `/Unspecified` | Relationship not defined |

> **MIME Type Auto-Inference:** When omitted, `bloodpdf` infers `text/xml` (`.xml`), `application/json` (`.json`), `text/csv` (`.csv`), `text/plain` (`.txt`), `application/pdf` (`.pdf`), or `application/octet-stream` otherwise.

> **PDF/A-2 vs PDF/A-3:** ISO 19005-2 (PDF/A-2) forbids non-PDF/A embedded file attachments. If attachments are passed with `pdfa-2b/2u/2a`, `bloodpdf` skips embedding them to preserve PDF/A-2 validity and emits an explicit warning advising you to use `pdfa-3b/3u/3a`.

---

## PDF/UA-1 & Accessible HTML Philosophy

### Core Design Principle: *Accessible HTML = Accessible PDF/UA-1*

Some PDF generators try to force PDF/UA-1 validators to pass by silently mutating or fabricating content — rewriting `<h3>` into `<h2>`, injecting fake `"Untitled Document"` titles, guessing `/Lang (en)` for non-English documents, or filling missing `<img alt>` with placeholder `"Image"`. That defeats accessibility: screen-reader users get wrong languages, broken heading semantics, and useless alt text.

`bloodpdf` follows a **strict and honest** model:

1. **Zero silent fabrication or mutation:** Your semantic HTML structure, heading levels (`H1`–`H6`), `<title>`, `<html lang>`, and `alt` attributes are preserved **verbatim** in the PDF structure tree.
2. **Engine-level PDF/UA mechanics handled automatically:** `bloodpdf` handles everything that belongs to the PDF container rather than the author's content — complete `/StructTreeRoot` & `/ParentTree`, `/MarkInfo << /Marked true >>`, `/ViewerPreferences << /DisplayDocTitle true >>`, `/Tabs /S` on every page, `/PDF/UA-1` XMP `pdfuaid:part=1`, `/Artifact` tagging of borders/backgrounds/margins/repeating headers/decorative elements, `/Link` `OBJR` annotations with `/Contents`, `/ToUnicode` for every glyph, `/ID` on `/Note`, and `/Table` `/Scope` / `/ColSpan` / `/RowSpan`.
3. **Actionable diagnostics on author gaps:** If your HTML is missing something required by PDF/UA-1 or Level-A PDF/A (`<title>`, `<html lang>`/`--lang`, missing `alt` on informative images, or skipped heading levels like `H1 → H3`), `bloodpdf` reports crisp warnings in `result.warnings` (and CLI stderr) so you can fix the HTML at the source.

### Checklist for 100% Clean PDF/UA-1 HTML

```html
<!doctype html>
<html lang="en-US">
<head>
  <meta charset="utf-8" />
  <title>Q4 2026 Financial Summary</title>
  <meta name="author" content="Acme Corp" />
  <meta name="description" content="Quarterly revenue and margin summary." />
  <meta name="keywords" content="finance, Q4, 2026" />
  <style>
    body { font-family: "IBM Plex Sans", sans-serif; }
  </style>
</head>
<body>
  <main>
    <h1>Q4 2026 Financial Summary</h1>
    <p>All figures in USD.</p>

    <h2>Revenue by Region</h2>
    <table>
      <caption>Regional Revenue Breakdown</caption>
      <thead>
        <tr>
          <th scope="col">Region</th>
          <th scope="col">Revenue</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row">EMEA</th>
          <td>$4.2M</td>
        </tr>
      </tbody>
    </table>

    <!-- Informative image: meaningful alt text -->
    <img src="data:image/png;base64,..." alt="Bar chart showing 24% YoY EMEA growth" />

    <!-- Decorative image: explicit empty alt="" -> emitted as /Artifact -->
    <img src="data:image/png;base64,..." alt="" />
  </main>
</body>
</html>
```

With the checklist above and an embedded TrueType font registered, `bloodpdf --pdf-standard pdfua-1` produces **zero warnings** and passes **veraPDF `ua1`** with **0 failed rules**.

---

## HTML5, WAI-ARIA 1.2 & AccName 1.2 Mapping (Blink Precedence)

When authoring accessible HTML, elements frequently combine native HTML attributes and WAI-ARIA attributes (for example, `aria-labelledby` alongside `aria-label` and `alt`, or `role="presentation"` on an element that also has `aria-label`). `bloodpdf` mirrors **Chromium Blink's `AXNodeObject` precedence rules** so screen-reader semantics match Chrome predictably.

### 1. Accessible Name Precedence (W3C AccName 1.2 / Blink `TextAlternative()`)

When computing `/Alt` for figures, formulas, links, and ARIA-labeled containers, `bloodpdf` evaluates sources in strict priority order:

| Priority | Source | Notes |
|---:|---|---|
| **1** | `aria-labelledby="id1 id2 ..."` | Space-separated IDREF list resolved lazily against the DOM; joins each referenced element's `aria-label` or text content with a single space — **even if the referenced element has `display: none` or `aria-hidden="true"`** (AccName 1.2 §2B). |
| **2** | `aria-label="..."` | Non-empty trimmed string. |
| **3** | Native element alternative | `<img alt="...">` (explicit `alt=""` with no ARIA name marks the image decorative → `/Artifact`), inline `<svg><title>...</title></svg>`, or MathML `<math alttext="...">`. |
| **4** | `title="..."` *(Figures)* / text content *(MathML)* | Fallback when none of the higher-priority sources are present. |

### 2. Explicit `role` Token List & PDF Structure Element Mapping

Per Blink `AXNodeObject::DetermineAriaRole()`, space-separated fallback token lists such as `role="unknown-custom region"` are scanned **left-to-right**, selecting the first recognized role. An explicit ARIA role overrides the native HTML element's implicit role (subject to Presentation Role Conflict Resolution below).

| HTML Element(s) | WAI-ARIA `role` Token(s) | PDF Structure Element (`/S`) | Special PDF Attributes |
|---|---|---|---|
| `<h1>`–`<h6>` | `heading` | `H1`–`H6` | Level resolved via Blink `HeadingLevel` (see §3) |
| `<p>`, `<pre>` | `paragraph` | `P` | — |
| `<blockquote>` | `blockquote` | `BlockQuote` | — |
| `<q>` | — | `Quote` | — |
| `<code>` | `code` | `Code` | — |
| `<article>` | `article` | `Art` | — |
| `<section>`, `<main>`, `<nav>`, `<aside>` | `main`, `navigation`, `region`, `complementary`, `search`, `form` | `Sect` | — |
| `<div>`, `<header>`, `<footer>`, `<figure>` | `group`, `generic` | `Div` | Fixed `<header>`/`<footer>` & `role="banner"`/`contentinfo` → `/Artifact` |
| `<ul>`, `<ol>` | `list` | `L` | — |
| `<li>` | `listitem` | `LI` (`Lbl` + `LBody`) | List marker in `Lbl`, item content in `LBody` |
| `<table>` | `table`, `grid`, `treegrid` | `Table` | — |
| `<caption>`, `<figcaption>` | `caption` | `Caption` | — |
| `<thead>` / `<tbody>` / `<tfoot>` | `rowgroup` (`TBody`) | `THead` / `TBody` / `TFoot` | Repeated `<thead>`/`<tfoot>` copies on subsequent pages → `/Artifact` |
| `<tr>` | `row` | `TR` | — |
| `<th>` | `columnheader`, `rowheader` | `TH` | `/A << /O /Table /Scope /Column\|/Row\|/Both /ColSpan /RowSpan >>` |
| `<td>` | `cell`, `gridcell` | `TD` | `/A << /O /Table /ColSpan /RowSpan >>` |
| `<a href="...">` | `link` | `Link` | Linked `OBJR` `/Annot` with `/Contents` |
| `<img>`, `<svg>` | `img`, `graphics-document`, `graphics-symbol` | `Figure` | `/Alt (...)`; unnamed text-bearing `<svg>` degrades to `Span`; pure graphical unnamed `<svg>` or `alt=""` → `/Artifact` |
| `<math>` | `math` | `Formula` | `/Alt (...)` from `aria-labelledby` > `aria-label` > `alttext` > expression text (ISO 14289-1 §7.7) |
| — | `note`, `doc-note`, `doc-footnote` | `Note` | Unique `/ID (note-N)` (ISO 14289-1 §7.9-1) |
| *(root)* | `document` | `Document` | — |

### 3. Heading Level Precedence (Blink `AXNodeObject::HeadingLevel()`)

1. Explicit `aria-level="N"` (positive integer; clamped to `1..6` for PDF 1.7 `H1`–`H6`).
2. Native `<h1>`–`<h6>` level (`1`–`6`).
3. WAI-ARIA 1.2 default level **`2`** (`H2`) for `role="heading"` without `aria-level` on a non-heading element (e.g. `<div role="heading">`).

### 4. Presentation Role Conflict Resolution & Layout Tables

Mirroring Blink / WAI-ARIA 1.2:

- `role="presentation"` or `role="none"` **removes** the element's semantic structure role (and emits `<img>`/`<svg>` as `/Artifact`).
- **Conflict resolution:** `role="presentation"` / `role="none"` is **ignored** when the element is focusable (`<a href="...">`) or carries a global ARIA naming attribute (`aria-label` or `aria-labelledby`). In that case, the element keeps its native semantic role (e.g. `<a href="..." role="presentation">` remains `/Link`; `<img alt="x" aria-label="Logo" role="none">` remains `/Figure`).
- **Layout tables (`<table role="presentation">` / `<table role="none">`):** Automatically strips implicit table semantics from owned table descendants (`<thead>`, `<tbody>`, `<tfoot>`, `<tr>`, `<th>`, `<td>`, `<caption>`) so PDF structure never contains orphaned `TR`/`TD` elements outside a `Table`. Inner text and non-table elements inside the cells remain in reading order.
- **`aria-hidden="true"`:** Excludes the entire element subtree from the PDF structure tree (painted as `/Artifact`), while still allowing `aria-labelledby` on another element to reference its text per AccName 1.2.

### 5. Table Header Scope & Span Precedence

- **`colspan` / `rowspan` vs ARIA:** Per Blink `AXTableCell`, native HTML `colspan` and `rowspan` take precedence over `aria-colspan` and `aria-rowspan`. Open-ended `rowspan="0"` is resolved accurately across the enclosing row group.
- **`<th scope>`:** Native `scope="row"|"rowgroup"` → `/Row`, `scope="col"|"colgroup"` → `/Column`, `scope="both"` → `/Both`. Explicit `role="columnheader"` sets `/Column` and `role="rowheader"` sets `/Row`. Any `<th>` inside `<thead>` without an explicit `scope` defaults to `/Column` (and in strict tagged standards `pdfa-2a`/`3a`/`ua1`, any remaining un-scoped `<th>` defaults to `/Column`).

### 6. Language Inheritance

- Document-level `/Lang` is taken from `--lang` / `options.lang` if set, otherwise from `<html lang="...">` (or `<html xml:lang="...">`).
- Element-level `lang="..."` (or `xml:lang="..."`) on any descendant emits `/Lang (...)` on that `/StructElem` (creating a `Span` if the element would otherwise be transparent, e.g. `<span lang="fr">Bonjour</span>`).

---

## Fonts, Color Management, Dates & Determinism

| Concern | Implementation in `bloodpdf` |
|---|---|
| **Font Embedding (`forbid_std14`)** | All PDF/A and PDF/UA profiles forbid unembedded Standard-14 fonts. If CSS requests an unregistered font family (such as `monospace` or `serif`) while at least one TrueType/WOFF1 font is registered, `bloodpdf` automatically falls back to a registered embedded font rather than silently dropping to unembedded Helvetica/Courier. If **no** custom font is registered at all, an explicit warning is emitted. |
| **Zero `.notdef` Glyphs (`forbid_notdef`)** | ISO 19005-2 §6.2.11.8 and ISO 14289-1 §7.21.8 prohibit rendering `.notdef` (GID 0). In compliance mode, missing characters are replaced with a fallback glyph or omitted with a diagnostic warning rather than emitting GID 0. |
| **Complete `/ToUnicode` (`require_unicode`)** | For `pdfa-2u`, `pdfa-2a`, `pdfa-3u`, `pdfa-3a`, and `pdfua-1`, every embedded CID glyph — including multi-pass shaped Arabic/RTL diacritics, ligatures, and supplementary emoji — receives an explicit Unicode mapping in its `/ToUnicode` CMap (never leaving a CID unmapped). |
| **Color Spaces & OutputIntent** | Every PDF/A document embeds a valid minimal **sRGB IEC61966-2.1 ICC v2.1.0** profile as a `/GTS_PDFA1` `/OutputIntent` (`/N 3`), enabling device-independent RGB/Gray content. **CMYK JPEGs** embedded inside a PDF/A document automatically receive a lossless `/ICCBased` **CMYK ICC v2.1.0** profile (`/N 4`) so `DeviceCMYK` images pass PDF/A color validation without recompression. |
| **Metadata Sync (`/Info` ↔ XMP)** | `<title>`, `<meta name="author">`, `<meta name="description">`, `<meta name="keywords">`, `Creator`, `Producer`, `CreationDate`, and `ModDate` are emitted identically in both the PDF `/Info` dictionary and the **uncompressed** XMP metadata packet (`dc:title`, `dc:creator`, `dc:description`, `pdf:Keywords`, `pdf:Producer`, `xmp:CreatorTool`, `xmp:CreateDate`, `xmp:ModifyDate`, plus `pdfaid:*` / `pdfuaid:*` / `fx:*`). |
| **Timestamps (`--creation-date`)** | Defaults to deterministic `2026-01-01T00:00:00Z` (`D:20260101000000Z`). Accepts both UTC (`YYYY-MM-DDTHH:MM:SSZ`) and timezone-offset ISO-8601 strings (`YYYY-MM-DDTHH:MM:SS+HH:MM` / `-HH:MM`), converting offsets accurately to PDF date syntax (`D:YYYYMMDDHHmmSS+HH'MM'`). |
| **Deterministic Trailer `/ID`** | Computed via pure-Blood RFC 1321 MD5 over document metadata, standard, date, page count, object offsets, and attachment manifests — guaranteeing identical SHA-256 outputs across runs and platforms. |
| **Artifact Tagging of Visual Effects** | Borders, box shadows, page margins, running headers/footers, repeated `<thead>`/`<tfoot>` copies, decorative images (`alt=""`), and `background-clip: text` (`7 Tr`) vector paths are cleanly bracketed in `/Artifact BMC ... EMC` so zero untagged content exists in PDF/A-2a, PDF/A-3a, or PDF/UA-1. |

---

## Verifying Compliance with veraPDF & `pdfdetach`

Install [veraPDF](https://verapdf.org/) (tested with **veraPDF 1.30.0**):

```sh
brew install verapdf
```

Validate each profile with its matching veraPDF flavour:

```sh
# PDF/A-2b / 2u / 2a
verapdf --flavour 2b out-2b.pdf
verapdf --flavour 2u out-2u.pdf
verapdf --flavour 2a out-2a.pdf

# PDF/A-3b / 3u / 3a (including Factur-X / ZUGFeRD / XRechnung)
verapdf --flavour 3b invoice-3b.pdf
verapdf --flavour 3u invoice-3u.pdf
verapdf --flavour 3a invoice-3a.pdf

# PDF/UA-1
verapdf --flavour ua1 report-ua1.pdf
```

Inspect embedded attachments in PDF/A-3 / Factur-X / ZUGFeRD files with Poppler's `pdfdetach`:

```sh
# List embedded attachments
pdfdetach -list invoice-facturx.pdf

# Extract all attachments to current directory
pdfdetach -saveall invoice-facturx.pdf
```

---

## Diagnostic Warnings Reference

All compliance warnings are non-fatal and returned in `RenderResult.warnings` (JS/TS, Python, .NET) or printed to `stderr` by the CLI:

| Warning Pattern | Cause | How to Fix |
|---|---|---|
| `pdf_standard requires embedded TrueType fonts; register a font via --font / registerFont` | No embedded TrueType/WOFF1 font was registered, so the engine fell back to an unembedded Standard-14 font. | Register at least one `.ttf` or `.woff` font via `--font` or `engine.registerFont(...)`. |
| `PDF/A-2 forbids non-PDF/A embedded file attachments; use PDF/A-3 (pdfa-3b/3u/3a) for attachments (skipped N attachment(s))` | Attachments were provided alongside `pdfa-2b`, `pdfa-2u`, or `pdfa-2a`. | Switch `pdfStandard` to `pdfa-3b`, `pdfa-3u`, or `pdfa-3a`. |
| `pdf_standard (<profile>): missing document <title> (required by PDF/UA-1 & tagged PDF/A)` | HTML has no `<title>` element (and no title override). | Add `<title>Descriptive Document Title</title>` inside `<head>`. |
| `pdf_standard (<profile>): missing document language (<html lang="..."> or --lang)` | Neither `<html lang="...">` nor `--lang` / `lang` option was set. | Add `<html lang="en-US">` (with the real document BCP-47 language) or pass `--lang`. |
| `pdf_standard (<profile>): heading hierarchy starts at H<n> instead of H1` | First heading in the document is `<h2>`–`<h6>` rather than `<h1>`. | Start the document heading outline with `<h1>` (or `role="heading" aria-level="1"`). |
| `pdf_standard (<profile>): heading hierarchy skips level (H<a> -> H<b>)` | Heading levels jump by more than 1 (e.g. `<h1>` followed directly by `<h3>`). | Use sequential heading levels (`h1` → `h2` → `h3`) without skipping levels. |
| `pdf_standard (<profile>): N non-decorative image(s)/figure(s) missing alt text (use alt="..." or alt="" for decorative images)` | One or more `<img>` or `<svg>` elements have no `alt`, `aria-label`, `aria-labelledby`, `<title>`, or `title` attribute. | Add meaningful `alt="..."` for informative images, or explicit `alt=""` (or `role="presentation"`) for purely decorative images. |
