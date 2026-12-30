using System.Buffers.Binary;
using System.IO.Compression;
using System.Runtime.InteropServices;
using Wasmtime;

// Produce native code only from the same trusted Wasm bundled in the SDK.
// Keep the original module for other platforms and Wasmtime versions.
var wasm = File.ReadAllBytes(args[0]);
var target = RuntimeInformation.ProcessArchitecture != Architecture.X64 ? null
    : OperatingSystem.IsLinux() ? "x86_64-unknown-linux-gnu"
    : OperatingSystem.IsWindows() ? "x86_64-pc-windows-msvc"
    : OperatingSystem.IsMacOS() ? "x86_64-apple-darwin"
    : null;
using var engine = new Engine(new Config().WithEpochInterruption(true).WithParallelCompilation(false));
var image = target == null ? null : BaselineCompiler.Compile(wasm, target);
// Check compatibility with the actual managed runtime before packaging.
using var module = image == null
    ? Module.FromBytes(engine, "bloodpdf.wasm", wasm)
    : Module.Deserialize(engine, "bloodpdf.wasm", image);
if (module.Imports.Count != 0)
    throw new InvalidDataException("Expected a zero-import renderer.");

// The process keeps the assembly mapped. Compressed, the image takes a third of the
// space there next to the copy that Wasmtime runs. Its size comes first.
image ??= module.Serialize();
var size = new byte[4];
BinaryPrimitives.WriteInt32LittleEndian(size, image.Length);
using var output = new MemoryStream();
output.Write(size);
using (var brotli = new BrotliStream(output, CompressionLevel.Optimal, leaveOpen: true))
    brotli.Write(image);
// Write in one go, so that an interrupted build leaves no newer, unfinished file behind.
File.WriteAllBytes(args[1], output.ToArray());
