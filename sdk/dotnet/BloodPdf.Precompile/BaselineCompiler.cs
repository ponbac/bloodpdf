using System.Runtime.InteropServices;

// Wasmtime.Dotnet 51 exposes the host compiler only. Use the same package's
// C API in the build tool so the build CPU cannot add requirements like AVX.
internal static class BaselineCompiler
{
    internal static byte[] Compile(byte[] wasm, string target)
    {
        var config = wasm_config_new();
        IntPtr engine;
        try
        {
            // Match Wasmtime.Dotnet's Config defaults and the SDK's epoch checks.
            wasmtime_config_wasm_component_model_async_set(config, false);
            if (OperatingSystem.IsMacOS())
                wasmtime_config_macos_use_mach_ports_set(config, false);
            wasmtime_config_epoch_interruption_set(config, true);
            Check(wasmtime_config_target_set(config, target));
            // x86-64-v2, in every x64 CPU since about 2011. Rounding is one
            // instruction with SSE4.1 and a call without. On an older CPU
            // loading fails and the SDK compiles the portable module instead.
            foreach (var feature in new[] { "has_sse3", "has_ssse3", "has_sse41", "has_sse42", "has_popcnt" })
                wasmtime_config_cranelift_flag_enable(config, feature);
            engine = wasm_engine_new_with_config(config);
            config = IntPtr.Zero; // ownership transferred
        }
        finally
        {
            if (config != IntPtr.Zero) wasm_config_delete(config);
        }

        if (engine == IntPtr.Zero)
            throw new InvalidOperationException($"Could not create Wasmtime engine for {target}.");
        try
        {
            Check(wasmtime_module_new(engine, wasm, (nuint)wasm.Length, out var module));
            try
            {
                Check(wasmtime_module_serialize(module, out var image));
                try
                {
                    var bytes = new byte[checked((int)image.Size)];
                    Marshal.Copy(image.Data, bytes, 0, bytes.Length);
                    return bytes;
                }
                finally { wasm_byte_vec_delete(ref image); }
            }
            finally { wasmtime_module_delete(module); }
        }
        finally { wasm_engine_delete(engine); }
    }

    private static void Check(IntPtr error)
    {
        if (error == IntPtr.Zero) return;
        wasmtime_error_message(error, out var message);
        try { throw new InvalidDataException(Marshal.PtrToStringUTF8(message.Data, checked((int)message.Size))); }
        finally
        {
            wasm_byte_vec_delete(ref message);
            wasmtime_error_delete(error);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ByteVec
    {
        public nuint Size;
        public IntPtr Data;
    }

    private const string Library = "wasmtime";
    [DllImport(Library)] private static extern IntPtr wasm_config_new();
    [DllImport(Library)] private static extern void wasm_config_delete(IntPtr config);
    [DllImport(Library)] private static extern void wasmtime_config_wasm_component_model_async_set(IntPtr config, [MarshalAs(UnmanagedType.I1)] bool enabled);
    [DllImport(Library)] private static extern void wasmtime_config_macos_use_mach_ports_set(IntPtr config, [MarshalAs(UnmanagedType.I1)] bool enabled);
    [DllImport(Library)] private static extern void wasmtime_config_epoch_interruption_set(IntPtr config, [MarshalAs(UnmanagedType.I1)] bool enabled);
    [DllImport(Library)] private static extern IntPtr wasmtime_config_target_set(IntPtr config, [MarshalAs(UnmanagedType.LPUTF8Str)] string target);
    [DllImport(Library)] private static extern void wasmtime_config_cranelift_flag_enable(IntPtr config, [MarshalAs(UnmanagedType.LPUTF8Str)] string flag);
    [DllImport(Library)] private static extern IntPtr wasm_engine_new_with_config(IntPtr config);
    [DllImport(Library)] private static extern void wasm_engine_delete(IntPtr engine);
    [DllImport(Library)] private static extern IntPtr wasmtime_module_new(IntPtr engine, byte[] wasm, nuint length, out IntPtr module);
    [DllImport(Library)] private static extern void wasmtime_module_delete(IntPtr module);
    [DllImport(Library)] private static extern IntPtr wasmtime_module_serialize(IntPtr module, out ByteVec image);
    [DllImport(Library)] private static extern void wasm_byte_vec_delete(ref ByteVec bytes);
    [DllImport(Library)] private static extern void wasmtime_error_message(IntPtr error, out ByteVec message);
    [DllImport(Library)] private static extern void wasmtime_error_delete(IntPtr error);
}
