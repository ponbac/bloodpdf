using Wasmtime;

namespace BloodPdf;

/// <summary>
/// Pure-Blood HTML5/CSS3-to-PDF 1.7 rendering engine backed by a zero-import WebAssembly instance running in Wasmtime.
/// </summary>
public sealed class BloodPdfEngine : IDisposable
{
    private const string EmbeddedWasmResourceName = "BloodPdf.bloodpdf.wasm";

    private const long DefaultMemoryBytes = 512L * 1024 * 1024;

    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Engine _engine;
    private readonly Wasmtime.Module _module;
    private readonly long _maxMemoryBytes;
    private readonly List<(string Family, byte[] Data, int Weight, bool Italic)> _fonts = new();
    private readonly Dictionary<string, byte[]> _images = new(StringComparer.Ordinal);
    private Store? _store;
    private WasmInstance? _instance;
    private bool _disposed;

    /// <summary>
    /// ABI version reported by <c>bloodpdf_abi_version()</c>.
    /// </summary>
    public int AbiVersion { get; }

    /// <summary>
    /// Host imports required by the loaded Wasm module (always <c>0</c>).
    /// </summary>
    public int HostImportCount { get; }

    /// <summary>
    /// Raw byte length of the loaded <c>bloodpdf.wasm</c> binary.
    /// </summary>
    public int WasmBytesLength { get; }

    /// <summary>
    /// Initializes a new <see cref="BloodPdfEngine"/> from the embedded zero-import <c>bloodpdf.wasm</c> resource.
    /// </summary>
    public BloodPdfEngine()
        : this(LoadEmbeddedWasmBytes())
    {
    }

    /// <summary>Loads the embedded module with a custom Wasm linear memory limit in bytes (default 512 MiB).</summary>
    public BloodPdfEngine(long maxMemoryBytes)
        : this(LoadEmbeddedWasmBytes(), maxMemoryBytes)
    {
    }

    /// <summary>
    /// Initializes a new <see cref="BloodPdfEngine"/> from a <c>bloodpdf.wasm</c> file path.
    /// </summary>
    public BloodPdfEngine(string wasmPath)
        : this(File.ReadAllBytes(wasmPath ?? throw new ArgumentNullException(nameof(wasmPath))))
    {
    }

    /// <summary>
    /// Initializes a new <see cref="BloodPdfEngine"/> from raw <c>bloodpdf.wasm</c> bytes.
    /// Verifies that the module has zero host imports before instantiation.
    /// </summary>
    public BloodPdfEngine(byte[] wasmBytes)
        : this(wasmBytes, DefaultMemoryBytes)
    {
    }

    /// <summary>Loads a custom module with a Wasm linear memory limit in bytes.</summary>
    public BloodPdfEngine(byte[] wasmBytes, long maxMemoryBytes)
    {
        if (maxMemoryBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(maxMemoryBytes));
        _maxMemoryBytes = maxMemoryBytes;
        if (wasmBytes is null)
            throw new ArgumentNullException(nameof(wasmBytes));
        if (wasmBytes.Length == 0)
            throw new BloodPdfException("bloodpdf.wasm bytes cannot be empty.");

        WasmBytesLength = wasmBytes.Length;
        _engine = new Engine(new Config().WithEpochInterruption(true));
        try
        {
            _module = Wasmtime.Module.FromBytes(_engine, "bloodpdf.wasm", wasmBytes);

            HostImportCount = _module.Imports.Count;
            if (HostImportCount != 0)
            {
                var names = string.Join(", ", _module.Imports.Select(i => $"{i.ModuleName}.{i.Name}"));
                throw new BloodPdfException(
                    $"bloodpdf.wasm must have 0 host imports, found {HostImportCount}: {names}");
            }

            AbiVersion = Execute(instance => instance.AbiVersion);
        }
        catch
        {
            _module?.Dispose();
            _engine.Dispose();
            throw;
        }
    }

    /// <summary>
    /// Persistently registers a TrueType (<c>.ttf</c>) font on this engine instance for UTF-8 text rendering.
    /// Registered fonts are reused across subsequent render calls with zero re-copy overhead.
    /// </summary>
    /// <param name="family">CSS font-family name (e.g. <c>"IBM Plex Sans"</c>).</param>
    /// <param name="ttfData">Raw TrueType font bytes.</param>
    /// <param name="weight">CSS numeric weight between 100 and 900 (default 400).</param>
    /// <param name="italic">Whether this font face is italic/oblique (default <see langword="false"/>).</param>
    /// <returns>Total number of registered fonts on this engine.</returns>
    public int RegisterFont(string family, byte[] ttfData, int weight = 400, bool italic = false)
    {
        if (string.IsNullOrWhiteSpace(family))
            throw new ArgumentException("Font registration requires a non-empty family name.", nameof(family));
        if (ttfData is null)
            throw new ArgumentNullException(nameof(ttfData));
        if (ttfData.Length == 0)
            throw new BloodPdfException($"Font \"{family}\" has empty TTF data.");

        return Execute(instance =>
        {
            var snapshot = (byte[])ttfData.Clone();
            var count = instance.RegisterFont(family, snapshot, weight, italic);
            _fonts.Add((family, snapshot, weight, italic));
            return count;
        });
    }

    /// <summary>Removes all persistently registered custom fonts.</summary>
    public void ClearFonts() => Execute(instance =>
    {
        instance.ClearFonts();
        _fonts.Clear();
        return 0;
    });

    /// <summary>
    /// Persistently registers and pre-encodes an image (PNG/JPEG/BMP/GIF) on this engine instance.
    /// Reference it from HTML via <c>&lt;img src="name"&gt;</c> or <c>&lt;img src="bloodpdf://name"&gt;</c>.
    /// </summary>
    public int RegisterImage(string name, byte[] imageData)
    {
        if (string.IsNullOrWhiteSpace(name))
            throw new ArgumentException("Image registration requires a non-empty name.", nameof(name));
        if (imageData is null)
            throw new ArgumentNullException(nameof(imageData));
        if (imageData.Length == 0)
            throw new BloodPdfException($"Image \"{name}\" has empty data.");

        return Execute(instance =>
        {
            var snapshot = (byte[])imageData.Clone();
            var count = instance.RegisterImage(name, snapshot);
            _images[name.Trim()] = snapshot;
            return count;
        });
    }

    /// <summary>Clears registered images and cached decoded image streams.</summary>
    public void ClearImages() => Execute(instance =>
    {
        instance.ClearImages();
        _images.Clear();
        return 0;
    });

    /// <summary>Clears registered fonts and images, cached output and diagnostics.</summary>
    public void Reset() => Execute(instance =>
    {
        instance.Reset();
        _fonts.Clear();
        _images.Clear();
        return 0;
    });

    /// <summary>Renders HTML to deterministic PDF 1.7 bytes.</summary>
    public byte[] Render(string html, RenderOptions? options = null) =>
        RenderDetailed(html, options).Pdf;

    /// <summary>Renders HTML with cancellation and default options.</summary>
    public byte[] Render(string html, CancellationToken cancellationToken) =>
        Render(html, null, cancellationToken);

    /// <summary>Renders HTML with cancellation while waiting or executing Wasm.</summary>
    public byte[] Render(string html, RenderOptions? options, CancellationToken cancellationToken) =>
        RenderDetailed(html, options, cancellationToken).Pdf;

    /// <summary>Renders HTML with page count, timing and warnings.</summary>
    public RenderResult RenderDetailed(string html, RenderOptions? options = null) =>
        RenderDetailed(html, options, default);

    /// <summary>Renders HTML with diagnostics, cancellation and default options.</summary>
    public RenderResult RenderDetailed(string html, CancellationToken cancellationToken) =>
        RenderDetailed(html, null, cancellationToken);

    /// <summary>Renders HTML with diagnostics and cancellation while waiting or executing Wasm.</summary>
    /// <exception cref="OperationCanceledException">The caller cancelled the operation.</exception>
    /// <exception cref="TimeoutException">The <see cref="RenderOptions.Timeout"/> expired.</exception>
    public RenderResult RenderDetailed(string html, RenderOptions? options, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(html);
        return Execute(instance => instance.RenderDetailed(html, options),
            options?.Timeout ?? RenderOptions.DefaultTimeout, cancellationToken);
    }

    private T Execute<T>(Func<WasmInstance, T> action, TimeSpan? timeout = null, CancellationToken token = default)
    {
        var limit = timeout ?? RenderOptions.DefaultTimeout;
        if (limit < TimeSpan.FromMilliseconds(1) || limit.TotalMilliseconds > int.MaxValue)
            throw new ArgumentOutOfRangeException(nameof(RenderOptions.Timeout), "Expected 1 to 2147483647 milliseconds.");

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(limit);
        try
        {
            _gate.Wait(deadline.Token);
            try
            {
                if (_disposed)
                    throw new ObjectDisposedException(nameof(BloodPdfEngine));

                if (_store == null)
                {
                    _store = new Store(_engine);
                    _store.SetLimits(memorySize: _maxMemoryBytes);
                }

                // Set the relative deadline before registration, even on a reused store.
                // Disposing this callback before releasing the gate isolates the next call.
                _store.SetEpochDeadline(1);
                using var interrupt = deadline.Token.Register(static state => ((Engine)state!).IncrementEpoch(), _engine);
                deadline.Token.ThrowIfCancellationRequested();
                if (_instance == null)
                {
                    _instance = new WasmInstance(_engine, _store, _module);
                    foreach (var font in _fonts)
                        _instance.RegisterFont(font.Family, font.Data, font.Weight, font.Italic);
                    foreach (var image in _images)
                        _instance.RegisterImage(image.Key, image.Value);
                }

                return action(_instance);
            }
            catch
            {
                // A trap may have interrupted a guest heap mutation. Do not call
                // blood_free or other guest code on this store, even during cleanup.
                DiscardStore();
                throw;
            }
            finally
            {
                _gate.Release();
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or TrapException { Type: TrapCode.Interrupt })
        {
            if (token.IsCancellationRequested)
                throw new OperationCanceledException("PDF operation cancelled.", ex, token);
            throw new TimeoutException($"PDF operation exceeded its {limit} time limit.", ex);
        }
        catch (WasmtimeException ex)
        {
            throw new BloodPdfException($"Wasm runtime error (memory limit {_maxMemoryBytes} bytes).", innerException: ex);
        }
    }

    private void DiscardStore()
    {
        _instance = null;
        _store?.Dispose();
        _store = null;
    }

    /// <summary>Releases the Wasmtime store, compiled module and registered resources.</summary>
    public void Dispose()
    {
        _gate.Wait();
        try
        {
            if (_disposed)
                return;
            _disposed = true;
            DiscardStore();
            _fonts.Clear();
            _images.Clear();
            _module.Dispose();
            _engine.Dispose();
        }
        finally
        {
            _gate.Release();
        }
    }

    private static byte[] LoadEmbeddedWasmBytes()
    {
        var asm = typeof(BloodPdfEngine).Assembly;
        using var stream = asm.GetManifestResourceStream(EmbeddedWasmResourceName)
            ?? throw new BloodPdfException(
                $"Embedded resource \"{EmbeddedWasmResourceName}\" not found in {asm.GetName().Name}.");

        using var ms = new MemoryStream((int)stream.Length);
        stream.CopyTo(ms);
        return ms.ToArray();
    }
}
