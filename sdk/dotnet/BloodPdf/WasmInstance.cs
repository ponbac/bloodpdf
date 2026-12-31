using System.Text;
using System.Text.Json;
using Wasmtime;

namespace BloodPdf;

// A store owns the entire guest heap, including its engine handle. The caller
// discards the store on any failure, so cleanup never re-enters a trapped guest.
internal sealed class WasmInstance
{
    private readonly Instance _instance;
    private readonly Memory _memory;

    private readonly Func<int, int, int> _bloodAlloc;
    private readonly Action<int, int> _bloodFree;
    private readonly Func<long, int> _reset;
    private readonly Func<long, int> _clearFonts;
    private readonly Function _registerFont;
    private readonly Function _registerImage;
    private readonly Func<long, int> _clearImages;
    private readonly Function? _registerAttachment;
    private readonly Func<long, int>? _clearAttachments;
    private readonly Function _setPageTemplates;
    private readonly Function? _setDocumentOptions;
    private readonly Func<long, double, int>? _setScale;
    private readonly Func<long, int, int, int>? _setMeasureAttr;
    private readonly Func<long, int>? _measurementsLen;
    private readonly Func<long, int, int, int>? _copyMeasurements;
    private readonly Function _render;
    private readonly Func<long, int> _outputLen;
    private readonly Func<long, int, int, int> _copyOutput;
    private readonly Func<long, int> _freeOutput;
    private readonly Func<long, int> _pageCount;
    private readonly Func<long, int> _warningsLen;
    private readonly Func<long, int, int, int> _copyWarnings;
    private readonly Func<long, int> _errorLen;
    private readonly Func<long, int, int, int> _copyError;

    private readonly long _handle;

    private static readonly JsonSerializerOptions MeasurementJson = new(JsonSerializerDefaults.Web);

    private const long MiB = 1024 * 1024;
    private long _retentionLimit;

    public int AbiVersion { get; }
    public bool IsOversized => _memory.GetLength() > _retentionLimit;

    public WasmInstance(Engine engine, Store store, Wasmtime.Module module)
    {
        using var linker = new Linker(engine);
        _instance = linker.Instantiate(store, module);

        _memory = _instance.GetMemory("memory")
            ?? throw new BloodPdfException("bloodpdf.wasm is missing exported memory.");

        _bloodAlloc = RequireFunc<int, int, int>("blood_alloc");
        _bloodFree = RequireAction<int, int>("blood_free");
        var abiVersion = RequireFunc<int>("bloodpdf_abi_version");
        var create = RequireFunc<long>("bloodpdf_create");
        // Keep validating the original ABI even though disposal frees the whole store.
        RequireFunc<long, int>("bloodpdf_destroy");
        _reset = RequireFunc<long, int>("bloodpdf_reset");
        _clearFonts = RequireFunc<long, int>("bloodpdf_clear_fonts");
        _registerFont = RequireFunction("bloodpdf_register_font");
        _registerImage = RequireFunction("bloodpdf_register_image");
        _clearImages = RequireFunc<long, int>("bloodpdf_clear_images");
        _registerAttachment = _instance.GetFunction("bloodpdf_register_attachment");
        _clearAttachments = _instance.GetFunction<long, int>("bloodpdf_clear_attachments");
        _setPageTemplates = RequireFunction("bloodpdf_set_page_templates");
        _setDocumentOptions = _instance.GetFunction("bloodpdf_set_document_options");
        _setScale = _instance.GetFunction<long, double, int>("bloodpdf_set_scale");
        _setMeasureAttr = _instance.GetFunction<long, int, int, int>("bloodpdf_set_measure_attr");
        _measurementsLen = _instance.GetFunction<long, int>("bloodpdf_measurements_len");
        _copyMeasurements = _instance.GetFunction<long, int, int, int>("bloodpdf_copy_measurements");
        _render = RequireFunction("bloodpdf_render");
        _outputLen = RequireFunc<long, int>("bloodpdf_output_len");
        _copyOutput = RequireFunc<long, int, int, int>("bloodpdf_copy_output");
        _freeOutput = RequireFunc<long, int>("bloodpdf_free_output");
        _pageCount = RequireFunc<long, int>("bloodpdf_page_count");
        _warningsLen = RequireFunc<long, int>("bloodpdf_warnings_len");
        _copyWarnings = RequireFunc<long, int, int, int>("bloodpdf_copy_warnings");
        _errorLen = RequireFunc<long, int>("bloodpdf_error_len");
        _copyError = RequireFunc<long, int, int, int>("bloodpdf_copy_error");

        var ctors = _instance.GetAction("__wasm_call_ctors");
        ctors?.Invoke();

        AbiVersion = abiVersion();
        _handle = create();
        if (_handle == 0)
            throw new BloodPdfException("bloodpdf_create() failed to allocate engine handle.");
    }

    public int RegisterFont(string family, byte[] ttfData, int weight, bool italic)
    {
        var normalizedWeight = Math.Clamp(weight, 100, 900);
        var familyBytes = Encoding.UTF8.GetBytes(family.Trim());

        var famSlice = WriteBytes(familyBytes);
        var dataSlice = WriteBytes(ttfData);
        var rc = Convert.ToInt32(_registerFont.Invoke(
            _handle,
            famSlice.Ptr,
            famSlice.Len,
            normalizedWeight,
            italic ? 1 : 0,
            dataSlice.Ptr,
            dataSlice.Len));

        if (rc < 0)
        {
            var message = ReadError(_handle);
            throw new BloodPdfException(
                string.IsNullOrEmpty(message) ? $"bloodpdf_register_font failed ({rc})" : message,
                rc);
        }

        FreeSlice(dataSlice);
        FreeSlice(famSlice);
        return rc;
    }

    public int RegisterImage(string name, byte[] imageData)
    {
        var nameBytes = Encoding.UTF8.GetBytes(name.Trim());

        var nameSlice = WriteBytes(nameBytes);
        var dataSlice = WriteBytes(imageData);
        var rc = Convert.ToInt32(_registerImage.Invoke(
            _handle,
            nameSlice.Ptr,
            nameSlice.Len,
            dataSlice.Ptr,
            dataSlice.Len));

        if (rc < 0)
        {
            var message = ReadError(_handle);
            throw new BloodPdfException(
                string.IsNullOrEmpty(message) ? $"bloodpdf_register_image failed ({rc})" : message,
                rc);
        }

        FreeSlice(dataSlice);
        FreeSlice(nameSlice);
        return rc;
    }

    public void ClearFonts()
    {
        var rc = _clearFonts(_handle);
        if (rc < 0)
            throw new BloodPdfException($"bloodpdf_clear_fonts failed ({rc})", rc);
    }

    public void ClearImages()
    {
        var rc = _clearImages(_handle);
        if (rc < 0)
            throw new BloodPdfException($"bloodpdf_clear_images failed ({rc})", rc);
    }

    public int RegisterAttachment(PdfAttachment attachment)
    {
        if (_registerAttachment is null)
            throw new BloodPdfException("Loaded bloodpdf.wasm does not export bloodpdf_register_attachment.");

        var nameSlice = WriteUtf8(attachment.Name);
        var mimeSlice = WriteUtf8(attachment.MimeType);
        var descSlice = WriteUtf8(attachment.Description);
        var dataSlice = WriteBytes(attachment.Data);
        var rc = Convert.ToInt32(_registerAttachment.Invoke(
            _handle,
            nameSlice.Ptr,
            nameSlice.Len,
            mimeSlice.Ptr,
            mimeSlice.Len,
            descSlice.Ptr,
            descSlice.Len,
            (int)attachment.Relationship,
            dataSlice.Ptr,
            dataSlice.Len));

        if (rc < 0)
        {
            var message = ReadError(_handle);
            throw new BloodPdfException(
                string.IsNullOrEmpty(message) ? $"bloodpdf_register_attachment failed ({rc})" : message,
                rc);
        }

        FreeSlice(dataSlice);
        FreeSlice(descSlice);
        FreeSlice(mimeSlice);
        FreeSlice(nameSlice);
        return rc;
    }

    public void ClearAttachments()
    {
        if (_clearAttachments is null)
            return;

        var rc = _clearAttachments(_handle);
        if (rc < 0)
            throw new BloodPdfException($"bloodpdf_clear_attachments failed ({rc})", rc);
    }

    public void Reset()
    {
        var rc = _reset(_handle);
        if (rc < 0)
            throw new BloodPdfException($"bloodpdf_reset failed ({rc})", rc);
    }

    public (byte[] Pdf, int PageCount, IReadOnlyList<string> Warnings, IReadOnlyList<ElementMeasurement> Measurements) Render(
        string html,
        RenderOptions? options,
        IReadOnlyList<PdfAttachment>? persistentAttachments = null)
    {
        // Linear memory only grows. Measure once after registrations, before
        // allocating inputs, so successive renders cannot raise their own limit.
        if (_retentionLimit == 0)
            _retentionLimit = Math.Max(16 * MiB, _memory.GetLength() + 10 * MiB);

        var pageW = options?.PageSize?.WidthPt ?? 0.0;
        var pageH = options?.PageSize?.HeightPt ?? 0.0;
        var margin = options?.Margin ?? PageMargin.Default;
        var stdCode = (int)(options?.PdfStandard ?? PdfStandard.None);
        // bloodpdf_render uses bit 1 to disable compression, bit 2 for tagged, bits 3..6 for PdfStandard,
        // and bit 7 to ignore CSS @page { size } dimensions (prefer_css_page_size = false).
        var renderFlags =
            (options?.Landscape == true ? 1 : 0) |
            (options?.Tagged == true ? 4 : 0) |
            ((stdCode & 0xF) << 3) |
            (options?.PreferCssPageSize == false ? 128 : 0);

        var perCallAttachments = options?.Attachments;
        var hasPerCallAttachments = perCallAttachments is { Count: > 0 };
        if (hasPerCallAttachments)
        {
            foreach (var att in perCallAttachments!)
                RegisterAttachment(att);
        }

        var htmlSlice = WriteUtf8(html);
        var cssSlice = WriteUtf8(options?.Css);
        var headerSlice = WriteUtf8(options?.HeaderTemplate);
        var footerSlice = WriteUtf8(options?.FooterTemplate);
        var dateSlice = WriteUtf8(options?.CreationDate?.Trim());
        var langSlice = WriteUtf8(options?.Lang?.Trim());
        var measureSlice = WriteUtf8(options?.MeasureAttr?.Trim());

        if (headerSlice.Len > 0 || footerSlice.Len > 0)
        {
            var set = Convert.ToInt32(_setPageTemplates.Invoke(
                _handle, headerSlice.Ptr, headerSlice.Len, footerSlice.Ptr, footerSlice.Len));
            if (set < 0)
                throw new BloodPdfException($"bloodpdf_set_page_templates failed ({set})", set);
        }

        if (dateSlice.Len > 0 || langSlice.Len > 0)
        {
            if (_setDocumentOptions is null)
                throw new BloodPdfException("Loaded bloodpdf.wasm does not export bloodpdf_set_document_options.");
            var setDoc = Convert.ToInt32(_setDocumentOptions.Invoke(
                _handle, dateSlice.Ptr, dateSlice.Len, langSlice.Ptr, langSlice.Len));
            if (setDoc < 0)
                throw new BloodPdfException($"bloodpdf_set_document_options failed ({setDoc})", setDoc);
        }

        if (options?.Scale is double scale && scale != 1.0)
        {
            if (_setScale is null)
                throw new BloodPdfException("Loaded bloodpdf.wasm does not export bloodpdf_set_scale.");
            var setScale = _setScale(_handle, scale);
            if (setScale < 0)
            {
                var errMsg = ReadError(_handle);
                throw new BloodPdfException(
                    string.IsNullOrEmpty(errMsg) ? $"bloodpdf_set_scale failed ({setScale})" : errMsg,
                    setScale);
            }
        }

        if (measureSlice.Len > 0)
        {
            if (_setMeasureAttr is null)
                throw new BloodPdfException("Loaded bloodpdf.wasm does not export bloodpdf_set_measure_attr.");
            var setMeasure = _setMeasureAttr(_handle, measureSlice.Ptr, measureSlice.Len);
            if (setMeasure < 0)
                throw new BloodPdfException($"bloodpdf_set_measure_attr failed ({setMeasure})", setMeasure);
        }

        var rc = Convert.ToInt32(_render.Invoke(
            _handle,
            htmlSlice.Ptr,
            htmlSlice.Len,
            cssSlice.Ptr,
            cssSlice.Len,
            pageW,
            pageH,
            margin.TopPt,
            margin.RightPt,
            margin.BottomPt,
            margin.LeftPt,
            renderFlags));

        if (rc < 0)
        {
            var errMsg = ReadError(_handle);
            var errWarnings = ReadWarnings(_handle);
            throw new BloodPdfException(
                string.IsNullOrEmpty(errMsg) ? $"bloodpdf_render failed ({rc})" : errMsg,
                rc,
                errWarnings);
        }

        var outLen = _outputLen(_handle);
        var pageCount = _pageCount(_handle);
        var warnings = ReadWarnings(_handle);
        var measurements = measureSlice.Len > 0 ? ReadMeasurements(_handle) : Array.Empty<ElementMeasurement>();

        byte[] pdf;
        if (outLen > 0)
        {
            var outPtr = _bloodAlloc(outLen, 16);
            if (outPtr == 0)
                throw new BloodPdfException($"Wasm blood_alloc({outLen}) failed for PDF output.");

            var copied = _copyOutput(_handle, outPtr, outLen);
            if (copied < 0)
                throw new BloodPdfException($"bloodpdf_copy_output failed ({copied})", copied);

            pdf = new byte[copied];
            _memory.GetSpan((long)(uint)outPtr, copied).CopyTo(pdf);
            _bloodFree(outPtr, outLen);
        }
        else
        {
            pdf = Array.Empty<byte>();
        }

        _freeOutput(_handle);

        FreeSlice(measureSlice);
        FreeSlice(langSlice);
        FreeSlice(dateSlice);
        FreeSlice(footerSlice);
        FreeSlice(headerSlice);
        FreeSlice(cssSlice);
        FreeSlice(htmlSlice);

        if (hasPerCallAttachments)
        {
            ClearAttachments();
            if (persistentAttachments != null)
            {
                foreach (var att in persistentAttachments)
                    RegisterAttachment(att);
            }
        }

        return (pdf, pageCount, warnings, measurements);
    }

    private (int Ptr, int Len) WriteUtf8(string? value)
    {
        if (string.IsNullOrEmpty(value))
            return (0, 0);

        var len = Encoding.UTF8.GetByteCount(value);
        var ptr = _bloodAlloc(len, 16);
        if (ptr == 0)
            throw new BloodPdfException($"Wasm blood_alloc({len}) failed.");

        Encoding.UTF8.GetBytes(value.AsSpan(), _memory.GetSpan((long)(uint)ptr, len));
        return (ptr, len);
    }

    private (int Ptr, int Len) WriteBytes(byte[] bytes)
    {
        if (bytes.Length == 0)
            return (0, 0);

        var ptr = _bloodAlloc(bytes.Length, 16);
        if (ptr == 0)
            throw new BloodPdfException($"Wasm blood_alloc({bytes.Length}) failed.");

        bytes.AsSpan().CopyTo(_memory.GetSpan((long)(uint)ptr, bytes.Length));
        return (ptr, bytes.Length);
    }

    private void FreeSlice((int Ptr, int Len) slice)
    {
        if (slice.Ptr != 0 && slice.Len > 0)
            _bloodFree(slice.Ptr, slice.Len);
    }

    private string ReadError(long handle)
    {
        var len = _errorLen(handle);
        if (len <= 0)
            return string.Empty;

        var ptr = _bloodAlloc(len, 16);
        if (ptr == 0)
            return string.Empty;

        var copied = _copyError(handle, ptr, len);
        var text = copied > 0 ? Encoding.UTF8.GetString(_memory.GetSpan((long)(uint)ptr, copied)) : string.Empty;
        _bloodFree(ptr, len);
        return text;
    }

    private IReadOnlyList<string> ReadWarnings(long handle)
    {
        var len = _warningsLen(handle);
        if (len <= 0)
            return Array.Empty<string>();

        var ptr = _bloodAlloc(len, 16);
        if (ptr == 0)
            return Array.Empty<string>();

        var copied = _copyWarnings(handle, ptr, len);
        var text = copied > 0 ? Encoding.UTF8.GetString(_memory.GetSpan((long)(uint)ptr, copied)) : string.Empty;
        _bloodFree(ptr, len);
        return text.Split('\n', StringSplitOptions.RemoveEmptyEntries);
    }

    private ElementMeasurement[] ReadMeasurements(long handle)
    {
        var len = _measurementsLen!(handle);
        if (len <= 0)
            return Array.Empty<ElementMeasurement>();

        var ptr = _bloodAlloc(len, 16);
        if (ptr == 0)
            throw new BloodPdfException($"Wasm blood_alloc({len}) failed for measurements.");

        var copied = _copyMeasurements!(handle, ptr, len);
        if (copied < 0)
        {
            _bloodFree(ptr, len);
            throw new BloodPdfException($"bloodpdf_copy_measurements failed ({copied})", copied);
        }
        var rows = JsonSerializer.Deserialize<ElementMeasurement[]>(
            _memory.GetSpan((long)(uint)ptr, copied), MeasurementJson);
        _bloodFree(ptr, len);
        return rows!;
    }

    private Function RequireFunction(string name) =>
        _instance.GetFunction(name)
            ?? throw new BloodPdfException($"bloodpdf.wasm is missing required export: {name}");

    private Func<TResult> RequireFunc<TResult>(string name) where TResult : struct =>
        _instance.GetFunction<TResult>(name)
            ?? throw new BloodPdfException($"bloodpdf.wasm is missing required export: {name}");

    private Func<T1, TResult> RequireFunc<T1, TResult>(string name) where TResult : struct =>
        _instance.GetFunction<T1, TResult>(name)
            ?? throw new BloodPdfException($"bloodpdf.wasm is missing required export: {name}");

    private Func<T1, T2, TResult> RequireFunc<T1, T2, TResult>(string name) where TResult : struct =>
        _instance.GetFunction<T1, T2, TResult>(name)
            ?? throw new BloodPdfException($"bloodpdf.wasm is missing required export: {name}");

    private Func<T1, T2, T3, TResult> RequireFunc<T1, T2, T3, TResult>(string name) where TResult : struct =>
        _instance.GetFunction<T1, T2, T3, TResult>(name)
            ?? throw new BloodPdfException($"bloodpdf.wasm is missing required export: {name}");

    private Action<T1, T2> RequireAction<T1, T2>(string name) =>
        _instance.GetAction<T1, T2>(name)
            ?? throw new BloodPdfException($"bloodpdf.wasm is missing required export: {name}");
}
