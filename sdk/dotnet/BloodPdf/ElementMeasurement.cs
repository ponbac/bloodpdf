namespace BloodPdf;

/// <summary>
/// Where an element is printed and whether its content fits. Lengths are in CSS px, without CSS transforms.
/// Sizes are those before <see cref="RenderOptions.Scale"/>, before content that is too wide for the page is
/// shrunk to fit it, and before page breaks. Content is too tall for its box
/// when <see cref="ScrollHeight"/> exceeds <see cref="ClientHeight"/> by more than rounding:
/// <c>ScrollHeight - ClientHeight &gt; 0.5</c>.
/// </summary>
public sealed record ElementMeasurement
{
    /// <summary>The value of the attribute named by <see cref="RenderOptions.MeasureAttr"/>.</summary>
    public string Value { get; init; } = "";

    /// <summary>
    /// The page the element starts on, from 1. <see langword="null"/>, with every length 0, for an element
    /// that has no box of its own (<c>display: none</c> or <c>contents</c>, inline elements, table row groups)
    /// or isn't placed in the text (running elements, footnotes, and positioned boxes that a parent clips
    /// completely).
    /// </summary>
    public int? Page { get; init; }

    /// <summary>The left edge of the border box, from the left edge of the paper.</summary>
    public double X { get; init; }

    /// <summary>The top edge of the border box, from the top edge of the paper.</summary>
    public double Y { get; init; }

    /// <summary>The width of the border box.</summary>
    public double Width { get; init; }

    /// <summary>The height of the border box, also when the element continues on later pages.</summary>
    public double Height { get; init; }

    /// <summary>The width inside the borders. For a table it includes the borders, as in the browser.</summary>
    public double ClientWidth { get; init; }

    /// <summary>The height inside the borders. For a table it includes the borders, as in the browser.</summary>
    public double ClientHeight { get; init; }

    /// <summary>The width of the content, also what <c>overflow: hidden</c> cuts off.</summary>
    public double ScrollWidth { get; init; }

    /// <summary>The height of the content, also what <c>overflow: hidden</c> cuts off.</summary>
    public double ScrollHeight { get; init; }
}
