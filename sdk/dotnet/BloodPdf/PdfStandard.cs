namespace BloodPdf;

/// <summary>
/// Target ISO PDF archival or accessibility compliance profile.
/// </summary>
public enum PdfStandard
{
    /// <summary>Standard PDF 1.7 without a compliance profile.</summary>
    None = 0,

    /// <summary>ISO 19005-2 PDF/A-2b (basic visual preservation).</summary>
    PdfA2b = 1,

    /// <summary>ISO 19005-2 PDF/A-2u (visual preservation + Unicode text mapping).</summary>
    PdfA2u = 2,

    /// <summary>ISO 19005-2 PDF/A-2a (accessible tagged PDF + Unicode).</summary>
    PdfA2a = 3,

    /// <summary>ISO 19005-3 PDF/A-3b (PDF/A-2b + arbitrary associated file attachments).</summary>
    PdfA3b = 4,

    /// <summary>ISO 19005-3 PDF/A-3u (PDF/A-2u + arbitrary associated file attachments).</summary>
    PdfA3u = 5,

    /// <summary>ISO 19005-3 PDF/A-3a (PDF/A-2a + arbitrary associated file attachments).</summary>
    PdfA3a = 6,

    /// <summary>ISO 14289-1 PDF/UA-1 (Universal Accessibility).</summary>
    PdfUa1 = 7,
}
