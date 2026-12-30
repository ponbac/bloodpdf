namespace BloodPdf;

/// <summary>
/// Relationship between an embedded file attachment and the PDF document (<c>/AFRelationship</c>).
/// </summary>
public enum AfRelationship
{
    /// <summary>Structured data representation (e.g. JSON, CSV, XML).</summary>
    Data = 0,

    /// <summary>Original source file from which the PDF was created.</summary>
    Source = 1,

    /// <summary>Alternative representation of the document (e.g. Factur-X / ZUGFeRD XML).</summary>
    Alternative = 2,

    /// <summary>Supplemental material accompanying the document.</summary>
    Supplement = 3,

    /// <summary>Unspecified relationship.</summary>
    Unspecified = 4,
}

/// <summary>
/// An embedded file attachment registered in <c>/EmbeddedFiles</c> and <c>/AF</c>.
/// </summary>
public sealed class PdfAttachment
{
    /// <summary>File name as stored in the PDF <c>/Filespec</c> (<c>/F</c> and <c>/UF</c>).</summary>
    public string Name { get; }

    /// <summary>Raw file bytes.</summary>
    public byte[] Data { get; }

    /// <summary>IANA MIME media type (e.g. <c>"text/xml"</c>, <c>"application/json"</c>).</summary>
    public string MimeType { get; }

    /// <summary>Human-readable attachment description (<c>/Desc</c>).</summary>
    public string Description { get; }

    /// <summary>Associated File relationship (<c>/AFRelationship</c>).</summary>
    public AfRelationship Relationship { get; }

    /// <summary>
    /// Creates a new <see cref="PdfAttachment"/> descriptor.
    /// </summary>
    public PdfAttachment(
        string name,
        byte[] data,
        string? mimeType = null,
        string? description = null,
        AfRelationship relationship = AfRelationship.Data)
    {
        if (string.IsNullOrWhiteSpace(name))
            throw new ArgumentException("Attachment requires a non-empty file name.", nameof(name));
        if (data is null)
            throw new ArgumentNullException(nameof(data));

        Name = name.Trim();
        Data = (byte[])data.Clone();
        MimeType = string.IsNullOrWhiteSpace(mimeType) ? InferMimeType(Name) : mimeType.Trim();
        Description = string.IsNullOrWhiteSpace(description) ? Name : description.Trim();
        Relationship = relationship;
    }

    private static string InferMimeType(string name)
    {
        if (name.EndsWith(".xml", StringComparison.OrdinalIgnoreCase)) return "text/xml";
        if (name.EndsWith(".json", StringComparison.OrdinalIgnoreCase)) return "application/json";
        if (name.EndsWith(".csv", StringComparison.OrdinalIgnoreCase)) return "text/csv";
        if (name.EndsWith(".txt", StringComparison.OrdinalIgnoreCase)) return "text/plain";
        if (name.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) return "application/pdf";
        return "application/octet-stream";
    }
}
