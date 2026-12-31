using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using BloodPdf;
using Xunit;

namespace BloodPdf.Tests;

public sealed class BloodPdfEngineTests
{
    private static string RepoRoot
    {
        get
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            while (dir is not null)
            {
                if (File.Exists(Path.Combine(dir.FullName, "workspace.blood")))
                    return dir.FullName;
                dir = dir.Parent;
            }
            throw new InvalidOperationException("Could not locate bloodpdf repository root.");
        }
    }

    private static string FontPath(string fileName) =>
        Path.Combine(RepoRoot, "web", "fonts", fileName);

    private static string CliPath =>
        Path.Combine(RepoRoot, "dist", "bloodpdf");

    private static string Sha256Hex(byte[] data) =>
        Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    private static void AssertValidPdf17(byte[] pdf)
    {
        Assert.NotEmpty(pdf);
        var head = Encoding.ASCII.GetString(pdf, 0, Math.Min(16, pdf.Length));
        Assert.StartsWith("%PDF-1.7", head, StringComparison.Ordinal);
        var tail = Encoding.ASCII.GetString(pdf, Math.Max(0, pdf.Length - 64), Math.Min(64, pdf.Length));
        Assert.Contains("%%EOF", tail, StringComparison.Ordinal);
        var fullLatin1 = Encoding.Latin1.GetString(pdf);
        Assert.Contains("xref\n", fullLatin1, StringComparison.Ordinal);
        Assert.Contains("startxref\n", fullLatin1, StringComparison.Ordinal);
    }

    private static byte[] RenderViaNativeCli(string html, params string[] extraArgs)
    {
        Assert.True(File.Exists(CliPath), $"Native CLI not found at {CliPath}");
        var psi = new ProcessStartInfo
        {
            FileName = CliPath,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("--stdin");
        psi.ArgumentList.Add("-o");
        psi.ArgumentList.Add("-");
        foreach (var arg in extraArgs)
            psi.ArgumentList.Add(arg);

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start bloodpdf CLI.");
        var stdoutTask = Task.Run(() =>
        {
            using var ms = new MemoryStream();
            proc.StandardOutput.BaseStream.CopyTo(ms);
            return ms.ToArray();
        });
        var stderrTask = proc.StandardError.ReadToEndAsync();

        var inputBytes = Encoding.UTF8.GetBytes(html);
        proc.StandardInput.BaseStream.Write(inputBytes, 0, inputBytes.Length);
        proc.StandardInput.BaseStream.Close();

        proc.WaitForExit(15_000);
        var pdfBytes = stdoutTask.GetAwaiter().GetResult();
        var stderr = stderrTask.GetAwaiter().GetResult();
        Assert.True(proc.ExitCode == 0, $"Native CLI exited with {proc.ExitCode}: {stderr}");
        return pdfBytes;
    }

    [Theory]
    [InlineData("display:grid")]
    [InlineData("display:table")]
    [InlineData("float:left")]
    [InlineData("position:absolute")]
    public void RendersLayoutsNestedToTheDepthLimit(string style)
    {
        const int depth = 120;
        var html = string.Concat(Enumerable.Repeat($"<div style=\"{style}\">t ", depth))
            + string.Concat(Enumerable.Repeat("</div>", depth));
        using var engine = new BloodPdfEngine();
        AssertValidPdf17(engine.Render(html));
    }

    [Fact]
    public void EngineLoadsEmbeddedZeroImportWasm()
    {
        using var engine = new BloodPdfEngine();
        Assert.Equal(1, engine.AbiVersion);
        Assert.Equal(0, engine.HostImportCount);
        Assert.True(engine.WasmBytesLength > 500_000);
        // The build and tests run on the same platform. A packaged image
        // should load here, while a portable-only build must compile Wasm.
        var resources = typeof(BloodPdfEngine).Assembly.GetManifestResourceNames();
        Assert.Equal(resources.Contains("BloodPdf.bloodpdf.cwasm.br"), engine.IsPrecompiled);
    }

    [Fact]
    public void CallerSuppliedWasmAlwaysReportsRuntimeCompilation()
    {
        using var engine = new BloodPdfEngine(Path.Combine(RepoRoot, "dist", "bloodpdf.wasm"));
        Assert.False(engine.IsPrecompiled);
        AssertValidPdf17(engine.Render("<p>Custom module</p>"));
    }

    [Fact]
    public void RendersSimpleHtmlToValidPdf17()
    {
        using var engine = new BloodPdfEngine();
        var res = engine.RenderDetailed(
            "<h1>Hello from BloodPdf .NET</h1><p>Zero-import WebAssembly PDF 1.7 engine.</p>",
            new RenderOptions
            {
                Css = "h1 { color: #b91c1c; }",
                PageSize = PageSize.A4,
                Margin = "15mm",
            });

        AssertValidPdf17(res.Pdf);
        Assert.Equal(1, res.PageCount);
        Assert.Equal(res.Pdf.Length, res.Bytes);
        Assert.True(res.RenderMs >= 0);

        // Determinism check across repeated renders
        var second = engine.Render(
            "<h1>Hello from BloodPdf .NET</h1><p>Zero-import WebAssembly PDF 1.7 engine.</p>",
            new RenderOptions
            {
                Css = "h1 { color: #b91c1c; }",
                PageSize = PageSize.A4,
                Margin = "15mm",
            });
        Assert.Equal(Sha256Hex(res.Pdf), Sha256Hex(second));
    }

    [Fact]
    public void RegistersIbmPlexFontsAndRendersUtf8TurkishAndCurrencies()
    {
        using var engine = new BloodPdfEngine();
        var regularCount = engine.RegisterFont(
            "IBM Plex Sans",
            File.ReadAllBytes(FontPath("IBMPlexSans-Regular.ttf")),
            weight: 400,
            italic: false);
        var boldCount = engine.RegisterFont(
            "IBM Plex Sans",
            File.ReadAllBytes(FontPath("IBMPlexSans-Bold.ttf")),
            weight: 700,
            italic: false);
        var italicCount = engine.RegisterFont(
            "IBM Plex Sans",
            File.ReadAllBytes(FontPath("IBMPlexSans-Italic.ttf")),
            weight: 400,
            italic: true);

        Assert.Equal(1, regularCount);
        Assert.Equal(2, boldCount);
        Assert.Equal(3, italicCount);

        const string html = """
            <!doctype html>
            <html>
            <head>
              <meta charset="utf-8">
              <style>
                body { font-family: 'IBM Plex Sans', sans-serif; font-size: 12pt; }
                h1 { font-weight: 700; }
                em { font-style: italic; }
              </style>
            </head>
            <body>
              <h1>Türkçe UTF-8 Fatura: ğüşiöçĞÜŞİÖÇ</h1>
              <p>Tutar: €3.180,00 / $3,450.00 / ₺114.600,00</p>
              <p><em>İtalik açıklama satırı — Şehir: İstanbul</em></p>
            </body>
            </html>
            """;

        var res = engine.RenderDetailed(html, new RenderOptions { PageSize = PageSize.A4, Margin = "15mm" });
        AssertValidPdf17(res.Pdf);
        Assert.Equal(1, res.PageCount);

        var pdfLatin1 = Encoding.Latin1.GetString(res.Pdf);
        Assert.Contains("/Subtype /Type0", pdfLatin1, StringComparison.Ordinal);
        Assert.Contains("/ToUnicode", pdfLatin1, StringComparison.Ordinal);

        engine.ClearFonts();
        engine.Reset();
        var fallback = engine.Render("<p>After reset</p>");
        AssertValidPdf17(fallback);
    }

    [Fact]
    public void RendersMultiPageTableWithRepeatingThead()
    {
        using var engine = new BloodPdfEngine();
        var rows = new StringBuilder();
        for (var i = 1; i <= 90; i++)
        {
            rows.Append($"<tr><td>Row {i:D3}</td><td>Region {(i % 4) + 1}</td><td>${i * 125}.00</td></tr>");
        }

        var html = $$"""
            <!doctype html>
            <html>
            <head>
              <style>
                table { width: 100%; border-collapse: collapse; font-size: 10pt; }
                th, td { border: 1px solid #cbd5e1; padding: 6pt 8pt; text-align: left; }
                thead th { background: #0f172a; color: #ffffff; }
              </style>
            </head>
            <body>
              <h1>Multi-Page Ledger</h1>
              <table>
                <thead><tr><th>Item</th><th>Region</th><th>Amount</th></tr></thead>
                <tbody>{{rows}}</tbody>
              </table>
            </body>
            </html>
            """;

        var res = engine.RenderDetailed(html, new RenderOptions { PageSize = PageSize.A4, Margin = "15mm" });
        AssertValidPdf17(res.Pdf);
        Assert.True(res.PageCount >= 3, $"Expected >= 3 pages, got {res.PageCount}");
    }

    [Fact]
    public void MatchesNativeCliOutputBitForBitSha256()
    {
        const string html = """
            <!doctype html>
            <html>
            <head>
              <meta charset="utf-8">
              <style>
                body { font-family: 'IBM Plex Sans', sans-serif; color: #0f172a; }
                h1 { font-size: 18pt; font-weight: 700; margin-bottom: 8pt; }
                .grid { display: flex; justify-content: space-between; border-bottom: 1px solid #cbd5e1; padding-bottom: 8pt; }
                table { width: 100%; border-collapse: collapse; margin-top: 12pt; }
                th, td { border: 1px solid #cbd5e1; padding: 5pt 7pt; }
              </style>
            </head>
            <body>
              <div class="grid">
                <h1>BloodPdf Determinism Check</h1>
                <span>ğüşiöçĞÜŞİÖÇ · € · $ · ₺</span>
              </div>
              <table>
                <thead><tr><th>SKU</th><th>Description</th><th>Total</th></tr></thead>
                <tbody>
                  <tr><td>BP-01</td><td>Zero-Import Wasm Core</td><td>$1,200.00</td></tr>
                  <tr><td>BP-02</td><td>UTF-8 TrueType Subsetter (€ / ₺)</td><td>€890.00</td></tr>
                </tbody>
              </table>
            </body>
            </html>
            """;

        var regularPath = FontPath("IBMPlexSans-Regular.ttf");
        var boldPath = FontPath("IBMPlexSans-Bold.ttf");

        using var engine = new BloodPdfEngine();
        engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes(regularPath), weight: 400, italic: false);
        engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes(boldPath), weight: 700, italic: false);

        var sdkPdf = engine.Render(html, new RenderOptions
        {
            PageSize = PageSize.A4,
            Margin = "15mm",
        });

        var cliPdf = RenderViaNativeCli(
            html,
            "--page-size", "A4",
            "--margin", "15mm",
            "--font", $"IBM Plex Sans={regularPath}",
            "--font", $"IBM Plex Sans={boldPath}");

        AssertValidPdf17(sdkPdf);
        AssertValidPdf17(cliPdf);
        Assert.Equal(cliPdf.Length, sdkPdf.Length);
        Assert.Equal(Sha256Hex(cliPdf), Sha256Hex(sdkPdf));
    }

    [Fact]
    public void PageSizeAndLandscapeOptionsEmitExpectedMediaBox()
    {
        using var engine = new BloodPdfEngine();
        var pdf = engine.Render(
            "<p>Landscape Letter</p>",
            new RenderOptions
            {
                PageSize = PageSize.Letter,
                Landscape = true,
                Margin = new PageMargin(36, 54),
            });

        AssertValidPdf17(pdf);
        var text = Encoding.Latin1.GetString(pdf);
        Assert.Contains("/MediaBox [0 0 792 612]", text, StringComparison.Ordinal);

        // Puppeteer formats + custom W,H + PreferCssPageSize (GH #99, #100)
        Assert.Contains("/MediaBox [0 0 792 1224]", Encoding.Latin1.GetString(engine.Render("<p>Tabloid</p>", new RenderOptions { PageSize = PageSize.Tabloid })), StringComparison.Ordinal);
        Assert.Contains("/MediaBox [0 0 1224 792]", Encoding.Latin1.GetString(engine.Render("<p>Ledger</p>", new RenderOptions { PageSize = PageSize.Ledger })), StringComparison.Ordinal);
        Assert.Contains("/MediaBox [0 0 298.08 420]", Encoding.Latin1.GetString(engine.Render("<p>A6</p>", new RenderOptions { PageSize = PageSize.A6 })), StringComparison.Ordinal);
        var customPdf = engine.Render("<p>Label</p>", new RenderOptions { PageSize = PageSize.Parse("100mm,50mm") });
        Assert.Contains("/MediaBox [0 0 283.92 142.08]", Encoding.Latin1.GetString(customPdf), StringComparison.Ordinal);
        var cliCustom = RenderViaNativeCli("<p>Label</p>", "--page-size", "100mm,50mm");
        Assert.Equal(Sha256Hex(customPdf), Sha256Hex(cliCustom));

        const string cssHtml = "<!doctype html><style>@page { size: 50mm 100mm }</style><p>Hi</p>";
        var cssWins = engine.Render(cssHtml, new RenderOptions { PageSize = PageSize.A4 });
        Assert.Contains("/MediaBox [0 0 142.08 282.96]", Encoding.Latin1.GetString(cssWins), StringComparison.Ordinal);
        var optWins = engine.Render(cssHtml, new RenderOptions { PageSize = PageSize.A4, PreferCssPageSize = false });
        Assert.Contains("/MediaBox [0 0 595.92 841.92]", Encoding.Latin1.GetString(optWins), StringComparison.Ordinal);
        var cliOpt = RenderViaNativeCli(cssHtml, "--page-size", "A4", "--no-prefer-css-page-size");
        Assert.Equal(Sha256Hex(optWins), Sha256Hex(cliOpt));
    }

    [Fact]
    public void TaggingIsPerRenderAndMatchesNativeCli()
    {
        using var engine = new BloodPdfEngine();
        const string html = "<h1>Report</h1><p>Summary</p>";
        var plain = engine.Render(html);
        var tagged = engine.RenderDetailed(html, new RenderOptions { Tagged = true, Landscape = true }).Pdf;

        AssertValidPdf17(tagged);
        var plainText = Encoding.Latin1.GetString(plain);
        var taggedText = Encoding.Latin1.GetString(tagged);
        foreach (var marker in new[] { "/StructTreeRoot", "/MarkInfo" })
        {
            Assert.DoesNotContain(marker, plainText);
            Assert.Contains(marker, taggedText);
        }
        Assert.Equal(plain, engine.Render(html));
        Assert.Equal(plain, RenderViaNativeCli(html));
        Assert.Equal(tagged, RenderViaNativeCli(html, "--tagged", "--landscape"));
    }

    [Fact]
    public void HeaderAndFooterTemplatesPrintForOneRenderOnly()
    {
        using var engine = new BloodPdfEngine();
        const string html = "<p>Body</p>";
        var plain = engine.Render(html);
        var templated = engine.Render(html, new RenderOptions
        {
            HeaderTemplate = "<div style=\"font-size:9pt\">Header</div>",
            FooterTemplate = "<div style=\"font-size:9pt\">Page <span class=\"pageNumber\"></span></div>",
        });

        AssertValidPdf17(templated);
        Assert.True(templated.Length > plain.Length);
        Assert.Equal(Sha256Hex(plain), Sha256Hex(engine.Render(html)));
    }

    [Fact]
    public void TimeoutInterruptsWasmAndRestoresRegisteredAssets()
    {
        using var engine = new BloodPdfEngine();
        const string html = "<p style='font-family: Test'>Recovery</p><img src='icon'>";
        var plain = engine.Render(html);
        var font = File.ReadAllBytes(FontPath("IBMPlexSans-Regular.ttf"));
        var image = Convert.FromBase64String(
            "iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAASklEQVR42u3NMQ0AAAgDsPnXg0As7OIgrYFmDkQikUgkEolEIpFIJBKJRCKRSCQSiUQikUgkEolEIpFIJJIHCQAAAAAAAAAAAFBZvz541kR8CpwAAAAASUVORK5CYII=");
        engine.RegisterFont("Test", font);
        engine.RegisterImage("icon", image);
        Array.Clear(font);
        Array.Clear(image);
        var expected = engine.Render(html);
        var taggedOptions = new RenderOptions { Tagged = true };
        var expectedTagged = engine.Render(html, taggedOptions);
        Assert.Contains("/StructTreeRoot", Encoding.Latin1.GetString(expectedTagged));
        Assert.Contains("/Subtype /Image", Encoding.Latin1.GetString(expected));
        Assert.Contains("/Subtype /Type0", Encoding.Latin1.GetString(expected));

        var large = string.Concat(Enumerable.Repeat("<p>Test paragraph</p>", 40_000));
        var error = Assert.Throws<TimeoutException>(() =>
            engine.RenderDetailed(large, new RenderOptions { Tagged = true, Timeout = TimeSpan.FromMilliseconds(20) }));
        Assert.IsType<OperationCanceledException>(Assert.IsType<Wasmtime.WasmtimeException>(error.InnerException).InnerException);
        Assert.Equal(expectedTagged, engine.Render(html, taggedOptions));
        Assert.Equal(expected, engine.Render(html));

        engine.ClearImages();
        engine.ClearFonts();
        using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(20));
        var cancelled = Assert.Throws<OperationCanceledException>(() => engine.Render(large, cancellation.Token));
        Assert.Equal(cancellation.Token, cancelled.CancellationToken);
        Assert.IsType<OperationCanceledException>(Assert.IsType<Wasmtime.WasmtimeException>(cancelled.InnerException).InnerException);
        Assert.Equal(plain, engine.Render(html));
    }

    [Fact]
    public void RejectsCancelledCallsAndInvalidLimits()
    {
        using var engine = new BloodPdfEngine();
        var cancelled = new CancellationToken(canceled: true);
        var error = Assert.Throws<OperationCanceledException>(() => engine.RenderDetailed("cancelled", cancelled));
        Assert.Equal(cancelled, error.CancellationToken);
        Assert.Throws<ArgumentOutOfRangeException>(() => engine.Render("test", new RenderOptions { Timeout = TimeSpan.Zero }));
        Assert.Throws<BloodPdfException>(() => new BloodPdfEngine(maxMemoryBytes: 1));
        AssertValidPdf17(engine.Render("next"));
    }

    [Fact]
    public async Task SharedCodeIsolatesInterruptsAndRegistrations()
    {
        using var first = new BloodPdfEngine();
        using var second = new BloodPdfEngine();
        first.RegisterFont("Private", File.ReadAllBytes(FontPath("IBMPlexSans-Regular.ttf")));
        const string probe = "<p style='font-family:Private'>Independent stores</p>";
        var custom = first.Render(probe);
        var plain = second.Render(probe);
        Assert.NotEqual(custom, plain);

        var large = string.Concat(Enumerable.Repeat("<p>Test paragraph</p>", 40_000));
        var report = string.Concat(Enumerable.Repeat(probe, 1500));
        var expected = second.Render(report);
        using var start = new Barrier(2);
        var other = Task.Factory.StartNew(() =>
        {
            start.SignalAndWait();
            return second.Render(report);
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        start.SignalAndWait();
        using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(20));
        var error = Assert.Throws<OperationCanceledException>(() => first.Render(large, cancellation.Token));
        Assert.Equal(cancellation.Token, error.CancellationToken);
        Assert.Equal(expected, await other);
        Assert.Equal(custom, first.Render(probe));
        first.Dispose();
        Assert.Equal(plain, second.Render(probe));
    }

    [Fact]
    public void EqualFontBuffersRemainIndependentAfterMutationAndRecovery()
    {
        using var first = new BloodPdfEngine();
        using var second = new BloodPdfEngine();
        var font = File.ReadAllBytes(FontPath("IBMPlexSans-Regular.ttf"));
        var copy = (byte[])font.Clone();
        first.RegisterFont("First", font);
        second.RegisterFont("Other", copy);
        const string html = "<p style='font-family:Other'>Café</p>";
        var expected = second.Render(html);
        Array.Clear(font);
        Array.Clear(copy);
        first.ClearFonts();
        Assert.NotEqual(first.Render(html), expected);
        var large = string.Concat(Enumerable.Repeat("<p>Test paragraph</p>", 40_000));
        Assert.Throws<TimeoutException>(() => second.Render(large, new RenderOptions { Timeout = TimeSpan.FromMilliseconds(20) }));
        Assert.Equal(expected, second.Render(html));
    }

    [Fact]
    public void MemoryLimitsArePerStoreAndRecoverAfterGrowthFailure()
    {
        using var small = new BloodPdfEngine(maxMemoryBytes: 4 * 1024 * 1024);
        using var other = new BloodPdfEngine();
        var expected = other.Render("<p>Small</p>");
        Assert.Throws<BloodPdfException>(() => small.Render(new string('x', 5 * 1024 * 1024)));
        Assert.Equal(expected, small.Render("<p>Small</p>"));
        Assert.Equal(expected, other.Render("<p>Small</p>"));

        small.RegisterFont("Test", File.ReadAllBytes(FontPath("IBMPlexSans-Regular.ttf")));
        const string html = "<p style='font-family:Test'>Small</p>";
        var registered = small.Render(html);
        Assert.NotEqual(expected, registered);
        Assert.Throws<BloodPdfException>(() => small.Render(new string('x', 5 * 1024 * 1024)));
        Assert.Equal(registered, small.Render(html));
    }

    [Fact]
    public void DisposedEngineThrowsObjectDisposedException()
    {
        var engine = new BloodPdfEngine();
        engine.Dispose();
        engine.Dispose(); // idempotent

        Assert.Throws<ObjectDisposedException>(() => engine.Render("<p>test</p>"));
    }

    [Fact]
    public async Task ParallelEnginesRenderIdenticalDocuments()
    {
        using var first = new BloodPdfEngine();
        using var second = new BloodPdfEngine();
        const string html = "<h1>A report</h1><p>Rendered in parallel</p>";
        var expected = first.Render(html);
        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(i =>
            Task.Run(() => (i % 2 == 0 ? first : second).Render(html))));
        Assert.All(results, pdf => Assert.Equal(expected, pdf));
    }

    [Fact]
    public void EmbeddedEnginesOwnTheirStoresAndRegistrations()
    {
        using var worker = new BloodPdfEngine();
        const string html = "<p style='font-family: Sample'>A café</p>";
        var plain = worker.Render(html);
        using (var other = new BloodPdfEngine())
        {
            other.RegisterFont("Sample", File.ReadAllBytes(FontPath("IBMPlexSans-Regular.ttf")));
            Assert.NotEqual(Sha256Hex(plain), Sha256Hex(other.Render(html)));
            Assert.Equal(plain, worker.Render(html));
        }
        Assert.Equal(plain, worker.Render(html));
    }

    [Fact]
    public void LargeRenderPreservesPrivateFontAndImageSnapshots()
    {
        using var engine = new BloodPdfEngine();
        const string html = "<p style='font-family:Sample'>A café</p><img src='icon'>";
        var font = File.ReadAllBytes(FontPath("IBMPlexSans-Regular.ttf"));
        var image = Convert.FromBase64String(
            "iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAASklEQVR42u3NMQ0AAAgDsPnXg0As7OIgrYFmDkQikUgkEolEIpFIJBKJRCKRSCQSiUQikUgkEolEIpFIJJIHCQAAAAAAAAAAAFBZvz541kR8CpwAAAAASUVORK5CYII=");
        engine.RegisterFont("Sample", font);
        engine.RegisterImage("icon", image);
        var expected = engine.Render(html);
        Assert.Contains("/Subtype /Type0", Encoding.Latin1.GetString(expected));
        Assert.Contains("/Subtype /Image", Encoding.Latin1.GetString(expected));
        Array.Clear(font);
        Array.Clear(image);

        var large = string.Concat(Enumerable.Repeat("<p>Test paragraph</p>", 50_000));
        AssertValidPdf17(engine.Render(large));
        Assert.Equal(expected, engine.Render(html));

        Assert.Throws<BloodPdfException>(() => engine.RegisterImage("icon", new byte[] { 0 }));
        Assert.Equal(expected, engine.Render(html));
    }

    [Fact]
    public void CustomModuleRemainsIndependentOfEmbeddedCode()
    {
        using var embedded = new BloodPdfEngine();
        const string html = "<p>naïve café</p>";
        var options = new RenderOptions { Css = "p { color: blue }", HeaderTemplate = "<b>été</b>" };
        var expected = embedded.Render(html, options);
        using (var custom = new BloodPdfEngine(Path.Combine(RepoRoot, "dist", "bloodpdf.wasm")))
            Assert.Equal(expected, custom.Render(html, options));
        Assert.Equal(expected, embedded.Render(html, options));
    }

    [Fact]
    public void PdfA3aWithAttachmentAndPdfUa1MatchNativeCli()
    {
        using var engine = new BloodPdfEngine();
        var fontPath = FontPath("IBMPlexSans-Regular.ttf");
        engine.RegisterFont("IBM Plex Sans", File.ReadAllBytes(fontPath));

        const string html =
            "<!doctype html><html lang=\"en-US\"><head><title>Invoice 2026</title></head>" +
            "<body style=\"font-family:'IBM Plex Sans',sans-serif\"><h1>Invoice</h1>" +
            "<p>See <a href=\"https://example.org\">details</a>.</p></body></html>";
        var xmlBytes = Encoding.UTF8.GetBytes("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Invoice><ID>2026</ID></Invoice>");

        var res = engine.RenderDetailed(html, new RenderOptions
        {
            PdfStandard = PdfStandard.PdfA3a,
            CreationDate = "2026-04-01T08:30:00Z",
            Attachments = new[]
            {
                new PdfAttachment("factur-x.xml", xmlBytes, "text/xml", "factur-x.xml", AfRelationship.Alternative),
            },
        });

        AssertValidPdf17(res.Pdf);
        Assert.Empty(res.Warnings);
        var text = Encoding.Latin1.GetString(res.Pdf);
        foreach (var marker in new[]
        {
            "/GTS_PDFA1",
            "<pdfaid:part>3</pdfaid:part>",
            "<pdfaid:conformance>A</pdfaid:conformance>",
            "/AFRelationship /Alternative",
            "/EmbeddedFiles",
            "/AF [",
            "/StructTreeRoot",
            "/ID [<",
        })
        {
            Assert.Contains(marker, text, StringComparison.Ordinal);
        }

        var xmlTmp = Path.Combine(Path.GetTempPath(), $"bloodpdf-test-{Guid.NewGuid():N}.xml");
        try
        {
            File.WriteAllBytes(xmlTmp, xmlBytes);
            var cliPdf = RenderViaNativeCli(
                html,
                "--font", $"IBM Plex Sans={fontPath}",
                "--pdf-standard", "pdfa-3a",
                "--creation-date", "2026-04-01T08:30:00Z",
                "--attach", $"{xmlTmp}:factur-x.xml:text/xml:alternative");
            Assert.Equal(Sha256Hex(res.Pdf), Sha256Hex(cliPdf));
        }
        finally
        {
            if (File.Exists(xmlTmp)) File.Delete(xmlTmp);
        }

        // Per-render attachments do not leak into subsequent PDF/UA-1 render
        var ua = engine.RenderDetailed(html, new RenderOptions
        {
            PdfStandard = PdfStandard.PdfUa1,
            Lang = "de-DE",
        });
        AssertValidPdf17(ua.Pdf);
        var uaText = Encoding.Latin1.GetString(ua.Pdf);
        Assert.Contains("<pdfuaid:part>1</pdfuaid:part>", uaText, StringComparison.Ordinal);
        Assert.Contains("/Lang (de-DE)", uaText, StringComparison.Ordinal);
        Assert.DoesNotContain("/EmbeddedFiles", uaText, StringComparison.Ordinal);
    }

    [Fact]
    public void MeasureAttr_ReportsElementsAndAppliesToOneRender()
    {
        using var engine = new BloodPdfEngine();
        const string html =
            "<!doctype html><style>@page { size: 600px 400px; margin: 20px } body { margin: 0 }</style>" +
            "<div data-m='å' style='width:100px;height:40px;overflow:hidden'><div style='height:60px'></div></div>" +
            "<p data-m='none' style='display:none'>x</p>";

        var result = engine.RenderDetailed(html, new RenderOptions { MeasureAttr = "DATA-m" });
        Assert.Equal(
            new[]
            {
                new ElementMeasurement
                {
                    Value = "å", Page = 1, X = 20, Y = 20, Width = 100, Height = 40,
                    ClientWidth = 100, ClientHeight = 40, ScrollWidth = 100, ScrollHeight = 60,
                },
                new ElementMeasurement { Value = "none" },
            },
            result.Measurements);

        var plain = engine.RenderDetailed(html);
        Assert.Empty(plain.Measurements);
        Assert.Equal(plain.Pdf, result.Pdf);
    }

    [Fact]
    public void PrintScaleOption_MatchesNativeCliAndValidatesRange()
    {
        using var engine = new BloodPdfEngine();
        const string html =
            "<!doctype html><style>" +
            "@page { size: A4; margin: 10mm }" +
            "body { margin: 0; font: 16px Helvetica }" +
            ".bar { width: 100%; height: 20px; background: #c33 }" +
            ".box { width: 400px; height: 40px; background: #36c }" +
            "</style><div class='bar'></div><div class='box'></div><p>Hello</p>";

        var r1 = engine.RenderDetailed(html, new RenderOptions { Scale = 1.0 });
        var r09 = engine.RenderDetailed(html, new RenderOptions { Scale = 0.9 });
        var rNext = engine.RenderDetailed(html);

        AssertValidPdf17(r09.Pdf);
        Assert.Equal(r1.Pdf, rNext.Pdf);
        Assert.NotEqual(r1.Pdf, r09.Pdf);
        Assert.Contains("/MediaBox [0 0 594.96 841.92]", Encoding.Latin1.GetString(r09.Pdf), StringComparison.Ordinal);

        var cliPdf = RenderViaNativeCli(html, "--scale", "0.9");
        Assert.Equal(Sha256Hex(r09.Pdf), Sha256Hex(cliPdf));

        Assert.Throws<ArgumentOutOfRangeException>(() => engine.RenderDetailed(html, new RenderOptions { Scale = 0.05 }));
        Assert.Throws<ArgumentOutOfRangeException>(() => engine.RenderDetailed(html, new RenderOptions { Scale = 2.5 }));
        Assert.Throws<ArgumentOutOfRangeException>(() => engine.RenderDetailed(html, new RenderOptions { Scale = double.NaN }));
    }
}
