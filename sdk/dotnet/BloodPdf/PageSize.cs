using System.Globalization;
using System.Text.RegularExpressions;

namespace BloodPdf;

/// <summary>
/// Page dimensions in PDF points (1 in = 72 pt, 1 mm = 72 / 25.4 pt).
/// </summary>
public readonly record struct PageSize
{
    private static readonly Regex LengthPattern = new(
        @"^(-?\d+(?:\.\d+)?)\s*(mm|cm|in|pt|px)?$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    /// <summary>ISO A0 (2383.94 × 3370.39 pt).</summary>
    public static readonly PageSize A0 = new(2383.94, 3370.39);

    /// <summary>ISO A1 (1683.78 × 2383.94 pt).</summary>
    public static readonly PageSize A1 = new(1683.78, 2383.94);

    /// <summary>ISO A2 (1190.55 × 1683.78 pt).</summary>
    public static readonly PageSize A2 = new(1190.55, 1683.78);

    /// <summary>ISO A3 (841.89 × 1190.55 pt).</summary>
    public static readonly PageSize A3 = new(841.89, 1190.55);

    /// <summary>ISO A4 (595.28 × 841.89 pt).</summary>
    public static readonly PageSize A4 = new(595.28, 841.89);

    /// <summary>ISO A5 (419.53 × 595.28 pt).</summary>
    public static readonly PageSize A5 = new(419.53, 595.28);

    /// <summary>ISO A6 (297.64 × 419.53 pt).</summary>
    public static readonly PageSize A6 = new(297.64, 419.53);

    /// <summary>US Letter (612.0 × 792.0 pt).</summary>
    public static readonly PageSize Letter = new(612.0, 792.0);

    /// <summary>US Legal (612.0 × 1008.0 pt).</summary>
    public static readonly PageSize Legal = new(612.0, 1008.0);

    /// <summary>US Tabloid (792.0 × 1224.0 pt).</summary>
    public static readonly PageSize Tabloid = new(792.0, 1224.0);

    /// <summary>US Ledger (1224.0 × 792.0 pt).</summary>
    public static readonly PageSize Ledger = new(1224.0, 792.0);

    /// <summary>Page width in PDF points.</summary>
    public double WidthPt { get; }

    /// <summary>Page height in PDF points.</summary>
    public double HeightPt { get; }

    /// <summary>
    /// Creates a custom page size in PDF points.
    /// </summary>
    public PageSize(double widthPt, double heightPt)
    {
        if (!double.IsFinite(widthPt) || widthPt <= 0)
            throw new ArgumentOutOfRangeException(nameof(widthPt), "Page width must be a positive finite number.");
        if (!double.IsFinite(heightPt) || heightPt <= 0)
            throw new ArgumentOutOfRangeException(nameof(heightPt), "Page height must be a positive finite number.");

        WidthPt = widthPt;
        HeightPt = heightPt;
    }

    /// <summary>
    /// Creates a custom page size from millimeter dimensions.
    /// </summary>
    public static PageSize FromMillimeters(double widthMm, double heightMm) =>
        new(widthMm * 72.0 / 25.4, heightMm * 72.0 / 25.4);

    /// <summary>
    /// Creates a custom page size from CSS length strings (e.g. <c>"210mm"</c>, <c>"8.5in"</c>, <c>"600pt"</c>).
    /// </summary>
    public static PageSize FromCssLengths(string width, string height) =>
        new(ParseLengthPt(width), ParseLengthPt(height));

    /// <summary>
    /// Parses a named page size (<c>A0</c>..<c>A6</c>, <c>Letter</c>, <c>Legal</c>, <c>Tabloid</c>, <c>Ledger</c>)
    /// or a custom <c>"W,H"</c> / <c>"W H"</c> length pair (e.g. <c>"100mm,50mm"</c>).
    /// </summary>
    public static PageSize Parse(string name)
    {
        if (string.IsNullOrWhiteSpace(name))
            throw new ArgumentException("Page size name cannot be empty.", nameof(name));

        var trimmed = name.Trim();
        switch (trimmed.ToLowerInvariant())
        {
            case "a0": return A0;
            case "a1": return A1;
            case "a2": return A2;
            case "a3": return A3;
            case "a4": return A4;
            case "a5": return A5;
            case "a6": return A6;
            case "letter": return Letter;
            case "legal": return Legal;
            case "tabloid": return Tabloid;
            case "ledger": return Ledger;
        }

        var parts = trimmed.Split(new[] { ',', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 2)
            return FromCssLengths(parts[0], parts[1]);

        throw new ArgumentException(
            $"Unsupported page size \"{name}\" (expected A0..A6, Letter, Legal, Tabloid, Ledger, \"W,H\", or new PageSize(w, h)).",
            nameof(name));
    }

    /// <summary>
    /// Converts a CSS length string (<c>pt</c>, <c>mm</c>, <c>cm</c>, <c>in</c>, <c>px</c>) to PDF points.
    /// </summary>
    public static double ParseLengthPt(string value)
    {
        if (value is null)
            throw new ArgumentNullException(nameof(value));

        var trimmed = value.Trim().ToLowerInvariant();
        var match = LengthPattern.Match(trimmed);
        if (!match.Success)
            throw new FormatException($"Invalid CSS length: \"{value}\".");

        var number = double.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture);
        var unit = match.Groups[2].Success ? match.Groups[2].Value : "pt";

        return unit switch
        {
            "pt" => number,
            "mm" => number * 72.0 / 25.4,
            "cm" => number * 72.0 / 2.54,
            "in" => number * 72.0,
            "px" => number * 0.75,
            _ => number,
        };
    }

    /// <summary>Implicitly converts a named page size string (e.g. <c>"A4"</c>) to <see cref="PageSize"/>.</summary>
    public static implicit operator PageSize(string name) => Parse(name);
}
