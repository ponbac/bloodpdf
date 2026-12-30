using System.IO.Compression;
using Wasmtime;

namespace BloodPdf;

// Only immutable code is shared. Each worker creates its own Store, guest memory
// and registrations. A caller-supplied module never enters this cache.
internal sealed class EmbeddedRenderer
{
    internal static readonly Lazy<EmbeddedRenderer> Shared = new(() => new EmbeddedRenderer());
    internal Engine Engine { get; }
    internal Wasmtime.Module Module { get; }
    internal int WasmLength { get; }
    internal bool IsPrecompiled { get; }

    private EmbeddedRenderer()
    {
        var assembly = typeof(EmbeddedRenderer).Assembly;
        using var wasm = assembly.GetManifestResourceStream("BloodPdf.bloodpdf.wasm")
            ?? throw new BloodPdfException("Missing embedded bloodpdf.wasm.");
        WasmLength = checked((int)wasm.Length);
        Engine = new Engine(new Config().WithEpochInterruption(true).WithParallelCompilation(false));

        // Deserialization loads executable code. Only trust the image packaged
        // inside this assembly, never a path, caller buffer or writable cache.
        using var native = assembly.GetManifestResourceStream("BloodPdf.bloodpdf.cwasm.br");
        if (native != null)
        {
            try
            {
                using var header = new BinaryReader(native);
                var length = header.ReadInt32();
                using var image = new BrotliStream(native, CompressionMode.Decompress);
                Module = Wasmtime.Module.Deserialize(Engine, "bloodpdf.wasm", Read(image, length));
                IsPrecompiled = true;
                return;
            }
            catch (WasmtimeException)
            {
                // Incompatible CPU, platform or runtime. Compile the portable
                // module once, serially to bound compiler working memory.
            }
        }
        Module = Wasmtime.Module.FromBytes(Engine, "bloodpdf.wasm", Read(wasm, WasmLength));
    }

    private static byte[] Read(Stream stream, int length)
    {
        using var reader = new BinaryReader(stream);
        return reader.ReadBytes(length);
    }
}
