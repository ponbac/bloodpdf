namespace BloodPdf;

/// <summary>
/// Options controlling a single HTML/CSS-to-PDF render call.
/// </summary>
public sealed class RenderOptions
{
    internal static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(30);

    /// <summary>
    /// Time limit including waiting for the engine and restoring registered assets.
    /// Defaults to 30 seconds. Set between 1 and 2147483647 milliseconds.
    /// </summary>
    public TimeSpan Timeout { get; set; } = DefaultTimeout;

    /// <summary>
    /// Optional extra CSS stylesheet applied in addition to document <c>&lt;style&gt;</c> tags.
    /// </summary>
    public string? Css { get; set; }

    /// <summary>
    /// Optional page size override (defaults to A4 or CSS <c>@page</c> size when <see langword="null"/>).
    /// </summary>
    public PageSize? PageSize { get; set; }

    /// <summary>
    /// When <see langword="true"/>, swaps page width and height for landscape orientation.
    /// </summary>
    public bool Landscape { get; set; }

    /// <summary>
    /// When <see langword="true"/> (default), CSS <c>@page { size }</c> overrides <see cref="PageSize"/>.
    /// Set to <see langword="false"/> to match Chrome/Puppeteer's <c>preferCSSPageSize: false</c> so <see cref="PageSize"/> wins.
    /// </summary>
    public bool PreferCssPageSize { get; set; } = true;

    /// <summary>
    /// Optional print scale factor between <c>0.1</c> and <c>2.0</c> (defaults to <c>1.0</c>),
    /// matching Chrome's <c>Page.printToPDF({ scale })</c>.
    /// </summary>
    public double? Scale { get; set; }

    /// <summary>
    /// Include PDF structure tags for assistive technology. Defaults to <see langword="false"/>.
    /// Automatically enabled when <see cref="PdfStandard"/> requires tagging (<c>PdfA2a</c>, <c>PdfA3a</c>, <c>PdfUa1</c>).
    /// </summary>
    public bool Tagged { get; set; }

    /// <summary>
    /// Optional ISO PDF archival or accessibility profile (PDF/A-2, PDF/A-3, PDF/UA-1). Defaults to <see cref="PdfStandard.None"/>.
    /// </summary>
    public PdfStandard PdfStandard { get; set; } = PdfStandard.None;

    /// <summary>
    /// Optional per-render embedded file attachments (<c>/EmbeddedFiles</c> + <c>/AF</c>).
    /// </summary>
    public IReadOnlyList<PdfAttachment>? Attachments { get; set; }

    /// <summary>
    /// Optional deterministic ISO-8601 UTC creation/modification timestamp (default <c>"2026-01-01T00:00:00Z"</c>).
    /// </summary>
    public string? CreationDate { get; set; }

    /// <summary>
    /// Optional BCP-47 document language override (e.g. <c>"en-US"</c>, <c>"de-DE"</c>).
    /// </summary>
    public string? Lang { get; set; }

    /// <summary>
    /// Optional page margin override (defaults to CSS <c>@page</c> rules or built-in engine margins when <see langword="null"/>).
    /// </summary>
    public PageMargin? Margin { get; set; }

    /// <summary>
    /// Optional HTML printed in the top margin of every page, with the meaning Puppeteer and Playwright give it.
    /// Elements with the class <c>pageNumber</c>, <c>totalPages</c> or <c>title</c> are filled in for each page.
    /// Text starts at 1px, as in Chrome, so set a <c>font-size</c>.
    /// </summary>
    public string? HeaderTemplate { get; set; }

    /// <summary>
    /// Optional HTML printed in the bottom margin of every page. See <see cref="HeaderTemplate"/>.
    /// </summary>
    public string? FooterTemplate { get; set; }

    /// <summary>
    /// Optional name of an attribute, for example <c>"data-measure"</c>. Every element that has it is listed
    /// in <see cref="RenderResult.Measurements"/>.
    /// </summary>
    public string? MeasureAttr { get; set; }
}
