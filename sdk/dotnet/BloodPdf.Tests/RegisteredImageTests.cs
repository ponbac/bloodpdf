using System.Text;
using Xunit;

namespace BloodPdf.Tests;

public sealed class RegisteredImageTests
{
    [Fact]
    public void ClearingNamesAllowsExactReuseAndReplacementBetweenTaggedRenders()
    {
        using var engine = new BloodPdfEngine();
        const string html = "<img src='bloodpdf://icon' alt='Square'>";
        var options = new RenderOptions { Tagged = true };
        var first = Convert.FromBase64String("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==");
        var second = (byte[])first.Clone();
        second[16] = 0; // Change the selected palette entry from white to cyan.
        var missing = engine.Render(html, options);

        byte[] Print(byte[] image)
        {
            Assert.Equal(1, engine.RegisterImage("icon", image));
            var pdf = engine.Render(html, options);
            Assert.Contains("/Subtype /Image", Encoding.Latin1.GetString(pdf));
            engine.ClearImages();
            Assert.Equal(missing, engine.Render(html, options));
            return pdf;
        }

        var expected = Print(first);
        Assert.NotEqual(expected, Print(second));
        Assert.Equal(expected, Print(first));
        for (var i = 0; i < 2; i++)
            Assert.Throws<BloodPdfException>(() => engine.RegisterImage("icon", new byte[] { 0 }));
        Assert.Equal(missing, engine.Render(html, options));
        Assert.Equal(expected, Print(first));
    }
}
