namespace BloodPdf;

/// <summary>
/// Detailed output returned by <see cref="BloodPdfEngine.RenderDetailed(string, RenderOptions)"/>.
/// </summary>
public sealed class RenderResult
{
    /// <summary>Deterministic PDF 1.7 binary payload.</summary>
    public byte[] Pdf { get; }

    /// <summary>Total number of pages in the rendered PDF.</summary>
    public int PageCount { get; }

    /// <summary>Wall-clock render duration in milliseconds.</summary>
    public double RenderMs { get; }

    /// <summary>Diagnostic warnings emitted by the engine, if any.</summary>
    public IReadOnlyList<string> Warnings { get; }

    /// <summary>The elements with the attribute <see cref="RenderOptions.MeasureAttr"/>, in document order.</summary>
    public IReadOnlyList<ElementMeasurement> Measurements { get; init; } = Array.Empty<ElementMeasurement>();

    /// <summary>Byte length of <see cref="Pdf"/>.</summary>
    public int Bytes => Pdf.Length;

    /// <summary>Creates a new <see cref="RenderResult"/>.</summary>
    public RenderResult(byte[] pdf, int pageCount, double renderMs, IReadOnlyList<string> warnings)
    {
        Pdf = pdf;
        PageCount = pageCount;
        RenderMs = renderMs;
        Warnings = warnings;
    }
}
