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
    /// Include PDF structure tags for assistive technology. Defaults to <see langword="false"/>.
    /// </summary>
    public bool Tagged { get; set; }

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
}
