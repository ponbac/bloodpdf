"""bloodpdf — Pure-Blood, zero-import WebAssembly HTML5/CSS3-to-PDF 1.7 engine for Python."""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import wasmtime

__all__ = [
    "BloodPdfError",
    "ElementMeasurement",
    "Engine",
    "PAGE_SIZES",
    "PdfAttachment",
    "RenderResult",
    "parse_length_pt",
    "parse_margin",
    "render",
    "render_detailed",
    "resolve_page_size",
]

__version__ = "1.8.2"

PAGE_SIZES: dict[str, tuple[float, float]] = {
    "A0": (2383.94, 3370.39),
    "A1": (1683.78, 2383.94),
    "A2": (1190.55, 1683.78),
    "A3": (841.89, 1190.55),
    "A4": (595.28, 841.89),
    "A5": (419.53, 595.28),
    "A6": (297.64, 419.53),
    "Letter": (612.0, 792.0),
    "Legal": (612.0, 1008.0),
    "Tabloid": (792.0, 1224.0),
    "Ledger": (1224.0, 792.0),
}

_LENGTH_RE = re.compile(r"^(-?\d+(?:\.\d+)?)\s*(mm|cm|in|pt|px)?$", re.IGNORECASE)

_REQUIRED_EXPORTS = (
    "blood_alloc",
    "blood_free",
    "bloodpdf_abi_version",
    "bloodpdf_create",
    "bloodpdf_destroy",
    "bloodpdf_reset",
    "bloodpdf_clear_fonts",
    "bloodpdf_register_font",
    "bloodpdf_register_image",
    "bloodpdf_clear_images",
    "bloodpdf_set_page_templates",
    "bloodpdf_render",
    "bloodpdf_output_len",
    "bloodpdf_copy_output",
    "bloodpdf_free_output",
    "bloodpdf_page_count",
    "bloodpdf_warnings_len",
    "bloodpdf_copy_warnings",
    "bloodpdf_error_len",
    "bloodpdf_copy_error",
)


class BloodPdfError(Exception):
    """Raised when bloodpdf fails to load Wasm, register fonts, or render a PDF."""

    def __init__(
        self,
        message: str,
        *,
        code: int = -1,
        warnings: Sequence[str] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.warnings: list[str] = list(warnings) if warnings else []


@dataclass(frozen=True)
class PdfAttachment:
    """Embedded file attachment (`/EmbeddedFiles` + `/AF`) for PDF/A-3 and general PDFs."""

    name: str
    data: bytes
    mime_type: str = ""
    description: str = ""
    relationship: str = "data"


@dataclass(frozen=True)
class ElementMeasurement:
    """Where the layout places an element and whether its content fits.

    Lengths are in CSS px, without CSS transforms. ``x`` and ``y`` are on the paper, the sizes are those
    before the print ``scale``, before content that is too wide for the page is shrunk to fit it, and
    before page breaks. ``client_width`` and ``client_height`` are the size inside the borders, but for a
    table they include the borders, as in the browser. Content is too tall for its box when ``scroll_height`` exceeds ``client_height`` by more than rounding:
    ``scroll_height - client_height > 0.5``.

    ``page`` is the page the element starts on, from 1. It is ``None``, with every length 0, for boxes that
    the layout leaves out: those of ``display: none`` and inline elements, for example, table row groups,
    running elements, footnotes, and most positioned boxes that a parent clips completely. A clipped box
    that the layout keeps has a page, also when nothing of it shows.
    """

    value: str
    page: int | None
    x: float
    y: float
    width: float
    height: float
    client_width: float
    client_height: float
    scroll_width: float
    scroll_height: float


@dataclass(frozen=True)
class RenderResult:
    """Detailed result returned by :meth:`Engine.render_detailed` and :func:`render_detailed`."""

    pdf: bytes
    page_count: int
    render_ms: float
    warnings: list[str]
    measurements: list[ElementMeasurement] = field(default_factory=list)
    """The elements with the attribute ``measure_attr``, in document order."""

    @property
    def bytes(self) -> int:
        """Byte length of the rendered PDF payload."""
        return len(self.pdf)


def parse_length_pt(value: float | int | str) -> float:
    """Convert a numeric point value or CSS length string (`pt`, `mm`, `cm`, `in`, `px`) to PDF points."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        f = float(value)
        if not math.isfinite(f):
            raise ValueError(f"Invalid length value: {value}")
        return f
    if not isinstance(value, str):
        raise TypeError(f"Expected number or CSS length string, got {type(value).__name__}")
    m = _LENGTH_RE.match(value.strip())
    if not m:
        raise ValueError(f'Invalid CSS length: "{value}"')
    n = float(m.group(1))
    unit = (m.group(2) or "pt").lower()
    if unit == "pt":
        return n
    if unit == "mm":
        return (n * 72.0) / 25.4
    if unit == "cm":
        return (n * 72.0) / 2.54
    if unit == "in":
        return n * 72.0
    if unit == "px":
        return n * 0.75
    return n


def parse_margin(
    margin: float | int | str | Mapping[str, float | int | str] | Sequence[float | int | str] | None,
) -> tuple[float, float, float, float]:
    """Parse a margin option into `(top, right, bottom, left)` in PDF points.

    Returns `(-1.0, -1.0, -1.0, -1.0)` when omitted so the engine uses CSS `@page` rules or defaults.
    """
    if margin is None or margin == "":
        return (-1.0, -1.0, -1.0, -1.0)
    if isinstance(margin, (int, float)) and not isinstance(margin, bool):
        v = parse_length_pt(margin)
        return (v, v, v, v)
    if isinstance(margin, str):
        parts = [parse_length_pt(p) for p in re.split(r"[\s,]+", margin.strip()) if p]
        if len(parts) == 1:
            return (parts[0], parts[0], parts[0], parts[0])
        if len(parts) == 2:
            return (parts[0], parts[1], parts[0], parts[1])
        if len(parts) == 3:
            return (parts[0], parts[1], parts[2], parts[1])
        if len(parts) == 4:
            return (parts[0], parts[1], parts[2], parts[3])
        raise ValueError(f'Invalid margin specification: "{margin}"')
    if isinstance(margin, Mapping):
        return (
            parse_length_pt(margin["top"]) if "top" in margin and margin["top"] is not None else -1.0,
            parse_length_pt(margin["right"]) if "right" in margin and margin["right"] is not None else -1.0,
            parse_length_pt(margin["bottom"]) if "bottom" in margin and margin["bottom"] is not None else -1.0,
            parse_length_pt(margin["left"]) if "left" in margin and margin["left"] is not None else -1.0,
        )
    if isinstance(margin, Sequence):
        parts = [parse_length_pt(p) for p in margin]
        if len(parts) == 1:
            return (parts[0], parts[0], parts[0], parts[0])
        if len(parts) == 2:
            return (parts[0], parts[1], parts[0], parts[1])
        if len(parts) == 3:
            return (parts[0], parts[1], parts[2], parts[1])
        if len(parts) == 4:
            return (parts[0], parts[1], parts[2], parts[3])
        raise ValueError(f"Invalid margin sequence length: {len(parts)}")
    raise TypeError(f"Unsupported margin option type: {type(margin).__name__}")


def resolve_page_size(
    page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None,
) -> tuple[float, float]:
    """Resolve a page size option into `(width_pt, height_pt)`.

    Returns `(0.0, 0.0)` when omitted (uses engine default A4 or CSS `@page`).
    """
    if page_size is None or page_size == "":
        return (0.0, 0.0)
    if isinstance(page_size, str):
        key = page_size.strip().lower()
        for name, dims in PAGE_SIZES.items():
            if name.lower() == key:
                return dims
        parts = [p for p in re.split(r"[\s,]+", page_size.strip()) if p]
        if len(parts) == 2:
            w, h = parse_length_pt(parts[0]), parse_length_pt(parts[1])
            if w > 0.0 and h > 0.0:
                return (w, h)
            raise ValueError(f'Invalid page_size "{page_size}": width and height must be positive')
        raise ValueError(
            f'Unsupported page_size: "{page_size}" '
            "(expected A0..A6, Letter, Legal, Tabloid, Ledger, 'W,H', or (width, height))"
        )
    if isinstance(page_size, Mapping):
        if "width" not in page_size or "height" not in page_size:
            raise ValueError('page_size mapping must include "width" and "height"')
        return (parse_length_pt(page_size["width"]), parse_length_pt(page_size["height"]))
    if isinstance(page_size, Sequence) and len(page_size) == 2:
        return (parse_length_pt(page_size[0]), parse_length_pt(page_size[1]))
    raise TypeError(f"Invalid page_size option: {page_size!r}")


_ASCII_LOWER_TABLE = str.maketrans(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "abcdefghijklmnopqrstuvwxyz",
)


def _normalize_font_family(raw: Any) -> str:
    """Normalize a font family name to match `font_clean_family_name()` in core."""
    if not isinstance(raw, str):
        return ""
    t = raw.strip()
    if len(t) >= 2 and ((t[0] == '"' and t[-1] == '"') or (t[0] == "'" and t[-1] == "'")):
        t = t[1:-1].strip()
    return t.translate(_ASCII_LOWER_TABLE)


def _normalize_weight(weight: int | str | None) -> int:
    if weight is None:
        return 400
    if isinstance(weight, int) and not isinstance(weight, bool):
        return max(100, min(900, weight))
    s = str(weight).strip().lower()
    if s in ("normal", "regular"):
        return 400
    if s == "bold":
        return 700
    return max(100, min(900, int(round(float(s)))))


def _normalize_italic(italic: bool | int | str | None) -> int:
    if isinstance(italic, (bool, int)):
        return 1 if italic else 0
    if isinstance(italic, str):
        return 1 if italic.strip().lower() in ("italic", "oblique") else 0
    return 0


_PDF_STANDARD_MAP: dict[str, int] = {
    "": 0,
    "none": 0,
    "pdfa-2b": 1,
    "pdf/a-2b": 1,
    "pdfa2b": 1,
    "2b": 1,
    "pdfa-2u": 2,
    "pdf/a-2u": 2,
    "pdfa2u": 2,
    "2u": 2,
    "pdfa-2a": 3,
    "pdf/a-2a": 3,
    "pdfa2a": 3,
    "2a": 3,
    "pdfa-3b": 4,
    "pdf/a-3b": 4,
    "pdfa3b": 4,
    "3b": 4,
    "pdfa-3u": 5,
    "pdf/a-3u": 5,
    "pdfa3u": 5,
    "3u": 5,
    "pdfa-3a": 6,
    "pdf/a-3a": 6,
    "pdfa3a": 6,
    "3a": 6,
    "pdfua-1": 7,
    "pdf/ua-1": 7,
    "pdfua1": 7,
    "ua1": 7,
    "ua-1": 7,
}

_AF_RELATIONSHIP_MAP: dict[str, int] = {
    "": 0,
    "data": 0,
    "source": 1,
    "alternative": 2,
    "supplement": 3,
    "unspecified": 4,
}


def _normalize_scale(scale: float | int | None) -> float:
    if scale is None:
        return 1.0
    if isinstance(scale, bool) or not isinstance(scale, (int, float)):
        raise TypeError(f"Expected number for scale, got {type(scale).__name__}")
    f = float(scale)
    if not math.isfinite(f) or f < 0.1 or f > 2.0:
        raise ValueError(f"Invalid scale: {scale} (expected a finite number between 0.1 and 2.0)")
    return f


def _normalize_pdf_standard(standard: str | None) -> int:
    if standard is None:
        return 0
    if not isinstance(standard, str):
        raise TypeError(f"Expected str for pdf_standard, got {type(standard).__name__}")
    key = standard.strip().lower()
    if key not in _PDF_STANDARD_MAP:
        raise ValueError(
            f'Unsupported pdf_standard: "{standard}" '
            "(expected none, pdfa-2b, pdfa-2u, pdfa-2a, pdfa-3b, pdfa-3u, pdfa-3a, or pdfua-1)"
        )
    return _PDF_STANDARD_MAP[key]


def _normalize_af_relationship(rel: str | None) -> int:
    if rel is None:
        return 0
    if not isinstance(rel, str):
        raise TypeError(f"Expected str for attachment relationship, got {type(rel).__name__}")
    key = rel.strip().lower()
    if key not in _AF_RELATIONSHIP_MAP:
        raise ValueError(
            f'Unsupported attachment relationship: "{rel}" '
            "(expected data, source, alternative, supplement, or unspecified)"
        )
    return _AF_RELATIONSHIP_MAP[key]


def _infer_attachment_mime(name: str) -> str:
    lower = name.lower()
    if lower.endswith(".xml"):
        return "text/xml"
    if lower.endswith(".json"):
        return "application/json"
    if lower.endswith(".csv"):
        return "text/csv"
    if lower.endswith(".txt"):
        return "text/plain"
    if lower.endswith(".pdf"):
        return "application/pdf"
    return "application/octet-stream"


def _normalize_attachment(item: PdfAttachment | Mapping[str, Any]) -> tuple[bytes, bytes, bytes, int, bytes]:
    if isinstance(item, PdfAttachment):
        name = item.name.strip()
        raw_data: Any = item.data
        mime = item.mime_type.strip()
        desc = item.description.strip()
        rel = _normalize_af_relationship(item.relationship)
    elif isinstance(item, Mapping):
        name = str(item.get("name", "")).strip()
        raw_data = item["data"]
        mime = str(item.get("mime_type", item.get("mimeType", "")) or "").strip()
        desc = str(item.get("description", "") or "").strip()
        rel = _normalize_af_relationship(item.get("relationship", "data"))
    else:
        raise TypeError(f"Expected PdfAttachment or mapping, got {type(item).__name__}")
    if not name:
        raise ValueError("Attachment requires a non-empty name")
    if isinstance(raw_data, (str, os.PathLike)):
        data_bytes = Path(raw_data).read_bytes() if isinstance(raw_data, os.PathLike) else raw_data.encode("utf-8")
    else:
        data_bytes = bytes(raw_data)
    if not mime:
        mime = _infer_attachment_mime(name)
    # Encode all UTF-8 metadata up front so invalid surrogates fail before any Wasm handle mutation.
    return (name.encode("utf-8"), mime.encode("utf-8"), desc.encode("utf-8"), rel, data_bytes)


def _load_default_wasm_bytes() -> bytes:
    here = Path(__file__).resolve()
    candidates = [
        here.with_name("bloodpdf.wasm"),
        here.parents[3] / "dist" / "bloodpdf.wasm",
    ]
    for path in candidates:
        if path.is_file():
            return path.read_bytes()
    searched = ", ".join(str(p) for p in candidates)
    raise BloodPdfError(
        f"Unable to locate bloodpdf.wasm (searched: {searched}). "
        "Pass wasm_path or wasm_bytes to Engine(), or build via `./scripts/build.sh --release`."
    )


class Engine:
    """Pure-Blood HTML5/CSS3-to-PDF 1.7 engine backed by a zero-import Wasmtime instance."""

    def __init__(
        self,
        wasm_path: str | os.PathLike[str] | None = None,
        *,
        wasm_bytes: bytes | bytearray | memoryview | None = None,
    ) -> None:
        if wasm_bytes is not None and wasm_path is not None:
            raise ValueError("Specify at most one of wasm_path or wasm_bytes")

        if wasm_bytes is not None:
            raw = bytes(wasm_bytes)
        elif wasm_path is not None:
            raw = Path(wasm_path).read_bytes()
        else:
            raw = _load_default_wasm_bytes()

        if not raw:
            raise BloodPdfError("bloodpdf.wasm bytes cannot be empty")

        self._lock = threading.RLock()
        self._closed = False
        self._wasm_bytes_length = len(raw)

        self._engine = wasmtime.Engine()
        self._module = wasmtime.Module(self._engine, raw)

        imports = list(self._module.imports)
        if imports:
            names = ", ".join(f"{i.module}.{i.name}" for i in imports)
            raise BloodPdfError(
                f"bloodpdf.wasm must have 0 host imports, found {len(imports)}: {names}"
            )
        self._imports = imports
        self._registered_fonts: list[tuple[str, bytes, int, int]] = []
        self._registered_images: list[tuple[str, bytes]] = []
        self._registered_attachments: list[tuple[bytes, bytes, bytes, int, bytes]] = []
        self._init_wasm_instance()

    def _init_wasm_instance(self) -> None:
        self._store = wasmtime.Store(self._engine)
        self._instance = wasmtime.Instance(self._store, self._module, [])
        exports = self._instance.exports(self._store)

        memory = exports.get("memory")
        if not isinstance(memory, wasmtime.Memory):
            raise BloodPdfError("bloodpdf.wasm is missing exported memory")
        self._memory: wasmtime.Memory = memory

        self._funcs: dict[str, wasmtime.Func] = {}
        for name in _REQUIRED_EXPORTS:
            fn = exports.get(name)
            if not isinstance(fn, wasmtime.Func):
                raise BloodPdfError(f"bloodpdf.wasm is missing required export: {name}")
            self._funcs[name] = fn
        for opt_name in (
            "bloodpdf_register_attachment",
            "bloodpdf_clear_attachments",
            "bloodpdf_set_document_options",
            "bloodpdf_set_scale",
            "bloodpdf_set_measure_attr",
            "bloodpdf_measurements_len",
            "bloodpdf_copy_measurements",
        ):
            opt_fn = exports.get(opt_name)
            if isinstance(opt_fn, wasmtime.Func):
                self._funcs[opt_name] = opt_fn

        ctors = exports.get("__wasm_call_ctors")
        if isinstance(ctors, wasmtime.Func):
            ctors(self._store)

        self._abi_version = int(self._funcs["bloodpdf_abi_version"](self._store)) & 0xFFFFFFFF
        self._handle = int(self._funcs["bloodpdf_create"](self._store))
        if self._handle == 0:
            raise BloodPdfError("bloodpdf_create() failed to allocate engine handle")

    def _recover_from_trap(self) -> None:
        """Re-instantiate the Wasm store after a trap or failed cleanup and restore persistent assets."""
        self._init_wasm_instance()
        for fam, ttf_bytes, w, it in self._registered_fonts:
            self._register_font_on_handle(self._handle, fam, ttf_bytes, weight=w, italic=bool(it))
        for img_name, img_bytes in self._registered_images:
            self._register_image_on_handle(self._handle, img_name, img_bytes)
        for att in self._registered_attachments:
            self._register_attachment_on_handle(self._handle, att)

    @property
    def abi_version(self) -> int:
        """ABI version reported by `bloodpdf_abi_version()`."""
        return self._abi_version

    @property
    def imports(self) -> list[wasmtime.ImportType]:
        """Host imports required by the Wasm module (always empty `[]`)."""
        return list(self._imports)

    @property
    def wasm_bytes_length(self) -> int:
        """Raw byte length of the loaded `bloodpdf.wasm` binary."""
        return self._wasm_bytes_length

    def __enter__(self) -> Engine:
        self._ensure_open()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def close(self) -> None:
        """Destroy the underlying Wasm engine handle (idempotent)."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            if getattr(self, "_handle", 0) != 0:
                try:
                    self._funcs["bloodpdf_destroy"](self._store, self._handle)
                except Exception:
                    pass
                self._handle = 0

    def _ensure_open(self) -> None:
        if self._closed or self._handle == 0:
            raise BloodPdfError("Engine has already been closed")

    def _write_bytes(self, data: bytes) -> tuple[int, int]:
        n = len(data)
        if n == 0:
            return (0, 0)
        ptr = int(self._funcs["blood_alloc"](self._store, n, 16)) & 0xFFFFFFFF
        if ptr == 0:
            raise BloodPdfError(f"Wasm blood_alloc({n}) failed")
        self._memory.write(self._store, data, ptr)
        return (ptr, n)

    def _free_slice(self, ptr: int, length: int) -> None:
        if ptr != 0 and length > 0:
            self._funcs["blood_free"](self._store, ptr, length)

    def _read_error(self, handle: int) -> str:
        n = int(self._funcs["bloodpdf_error_len"](self._store, handle)) & 0xFFFFFFFF
        if n == 0:
            return ""
        ptr = int(self._funcs["blood_alloc"](self._store, n, 16)) & 0xFFFFFFFF
        if ptr == 0:
            return ""
        try:
            copied = int(self._funcs["bloodpdf_copy_error"](self._store, handle, ptr, n))
            if copied <= 0:
                return ""
            return bytes(self._memory.read(self._store, ptr, ptr + copied)).decode("utf-8", errors="replace")
        finally:
            self._funcs["blood_free"](self._store, ptr, n)

    def _read_warnings(self, handle: int) -> list[str]:
        n = int(self._funcs["bloodpdf_warnings_len"](self._store, handle)) & 0xFFFFFFFF
        if n == 0:
            return []
        ptr = int(self._funcs["blood_alloc"](self._store, n, 16)) & 0xFFFFFFFF
        if ptr == 0:
            return []
        try:
            copied = int(self._funcs["bloodpdf_copy_warnings"](self._store, handle, ptr, n))
            if copied <= 0:
                return []
            text = bytes(self._memory.read(self._store, ptr, ptr + copied)).decode("utf-8", errors="replace")
            return [line for line in text.split("\n") if line]
        finally:
            self._funcs["blood_free"](self._store, ptr, n)

    def _read_measurements(self, handle: int) -> list[ElementMeasurement]:
        n = int(self._funcs["bloodpdf_measurements_len"](self._store, handle)) & 0xFFFFFFFF
        if n == 0:
            return []
        ptr = int(self._funcs["blood_alloc"](self._store, n, 16)) & 0xFFFFFFFF
        if ptr == 0:
            raise BloodPdfError(f"Wasm blood_alloc({n}) failed for measurements")
        copy_trapped = False
        try:
            copied = int(self._funcs["bloodpdf_copy_measurements"](self._store, handle, ptr, n))
            if copied < 0:
                raise BloodPdfError(f"bloodpdf_copy_measurements failed ({copied})", code=copied)
            rows = json.loads(bytes(self._memory.read(self._store, ptr, ptr + copied)))
        except (wasmtime.Trap, wasmtime.WasmtimeError):
            copy_trapped = True
            raise
        finally:
            if not copy_trapped:
                self._funcs["blood_free"](self._store, ptr, n)
        return [
            ElementMeasurement(
                value=row["value"],
                page=row["page"],
                x=row["x"],
                y=row["y"],
                width=row["width"],
                height=row["height"],
                client_width=row["clientWidth"],
                client_height=row["clientHeight"],
                scroll_width=row["scrollWidth"],
                scroll_height=row["scrollHeight"],
            )
            for row in rows
        ]

    def _register_font_on_handle(
        self,
        handle: int,
        family: str,
        data: bytes | bytearray | memoryview | str | os.PathLike[str],
        weight: int | str = 400,
        italic: bool | str = False,
    ) -> int:
        if not isinstance(family, str) or not family.strip():
            raise ValueError("Font registration requires a non-empty family name")
        if isinstance(data, (str, os.PathLike)):
            ttf_bytes = Path(data).read_bytes()
        else:
            ttf_bytes = bytes(data)
        if not ttf_bytes:
            raise BloodPdfError(f'Font "{family}" has empty TTF data')

        fam_bytes = family.strip().encode("utf-8")
        w = _normalize_weight(weight)
        it = _normalize_italic(italic)

        fam_ptr = fam_len = data_ptr = data_len = 0
        try:
            fam_ptr, fam_len = self._write_bytes(fam_bytes)
            data_ptr, data_len = self._write_bytes(ttf_bytes)
            rc = int(
                self._funcs["bloodpdf_register_font"](
                    self._store,
                    handle,
                    fam_ptr,
                    fam_len,
                    w,
                    it,
                    data_ptr,
                    data_len,
                )
            )
            if rc < 0:
                msg = self._read_error(handle)
                raise BloodPdfError(msg or f"bloodpdf_register_font failed ({rc})", code=rc)
            return rc
        finally:
            self._free_slice(data_ptr, data_len)
            self._free_slice(fam_ptr, fam_len)

    def register_font(
        self,
        family: str,
        data: bytes | bytearray | memoryview | str | os.PathLike[str],
        *,
        weight: int | str = 400,
        italic: bool | str = False,
    ) -> int:
        """Persistently register a TrueType (`.ttf`) font on this engine instance."""
        if not isinstance(family, str) or not family.strip():
            raise ValueError("Font registration requires a non-empty family name")
        if isinstance(data, (str, os.PathLike)):
            ttf_bytes = Path(data).read_bytes()
        else:
            ttf_bytes = bytes(data)
        if not ttf_bytes:
            raise BloodPdfError(f'Font "{family}" has empty TTF data')
        fam_clean = family.strip()
        w = _normalize_weight(weight)
        it = _normalize_italic(italic)
        with self._lock:
            self._ensure_open()
            try:
                rc = self._register_font_on_handle(self._handle, fam_clean, ttf_bytes, weight=w, italic=bool(it))
                self._registered_fonts.append((fam_clean, ttf_bytes, w, it))
                return rc
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during register_font: {exc}") from exc

    def clear_fonts(self) -> None:
        """Remove all persistently registered custom fonts from this engine instance."""
        with self._lock:
            self._ensure_open()
            try:
                rc = int(self._funcs["bloodpdf_clear_fonts"](self._store, self._handle))
                if rc < 0:
                    raise BloodPdfError(f"bloodpdf_clear_fonts failed ({rc})", code=rc)
                self._registered_fonts.clear()
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                self._registered_fonts.clear()
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during clear_fonts: {exc}") from exc

    def _register_image_on_handle(self, handle: int, name: str, img_bytes: bytes) -> int:
        name_bytes = name.strip().encode("utf-8")
        name_ptr = name_len = data_ptr = data_len = 0
        try:
            name_ptr, name_len = self._write_bytes(name_bytes)
            data_ptr, data_len = self._write_bytes(img_bytes)
            rc = int(
                self._funcs["bloodpdf_register_image"](
                    self._store,
                    handle,
                    name_ptr,
                    name_len,
                    data_ptr,
                    data_len,
                )
            )
            if rc < 0:
                msg = self._read_error(handle)
                raise BloodPdfError(msg or f"bloodpdf_register_image failed ({rc})", code=rc)
            return rc
        finally:
            self._free_slice(data_ptr, data_len)
            self._free_slice(name_ptr, name_len)

    def register_image(
        self,
        name: str,
        data: bytes | bytearray | memoryview | str | os.PathLike[str],
    ) -> int:
        """Persistently register & pre-encode an image (PNG/JPEG/BMP/GIF) on this engine handle."""
        if not isinstance(name, str) or not name.strip():
            raise ValueError("Image registration requires a non-empty image name")
        if isinstance(data, (str, os.PathLike)):
            img_bytes = Path(data).read_bytes()
        else:
            img_bytes = bytes(data)
        if not img_bytes:
            raise BloodPdfError(f'Image "{name}" has empty data')

        name_clean = name.strip()
        name_clean.encode("utf-8")
        with self._lock:
            self._ensure_open()
            try:
                rc = self._register_image_on_handle(self._handle, name_clean, img_bytes)
                self._registered_images = [
                    item for item in self._registered_images if item[0] != name_clean
                ]
                self._registered_images.append((name_clean, img_bytes))
                return rc
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during register_image: {exc}") from exc

    def clear_images(self) -> None:
        """Remove registered image names. Reset the engine to release the bounded image cache."""
        with self._lock:
            self._ensure_open()
            try:
                rc = int(self._funcs["bloodpdf_clear_images"](self._store, self._handle))
                if rc < 0:
                    raise BloodPdfError(f"bloodpdf_clear_images failed ({rc})", code=rc)
                self._registered_images.clear()
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                self._registered_images.clear()
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during clear_images: {exc}") from exc

    def _register_attachment_on_handle(
        self, handle: int, att: tuple[bytes, bytes, bytes, int, bytes]
    ) -> int:
        name_bytes, mime_bytes, desc_bytes, rel, data_bytes = att
        name_ptr = name_len = mime_ptr = mime_len = desc_ptr = desc_len = data_ptr = data_len = 0
        try:
            name_ptr, name_len = self._write_bytes(name_bytes)
            mime_ptr, mime_len = self._write_bytes(mime_bytes)
            desc_ptr, desc_len = self._write_bytes(desc_bytes)
            data_ptr, data_len = self._write_bytes(data_bytes)
            rc = int(
                self._funcs["bloodpdf_register_attachment"](
                    self._store,
                    handle,
                    name_ptr,
                    name_len,
                    mime_ptr,
                    mime_len,
                    desc_ptr,
                    desc_len,
                    rel,
                    data_ptr,
                    data_len,
                )
            )
            if rc < 0:
                msg = self._read_error(handle)
                raise BloodPdfError(msg or f"bloodpdf_register_attachment failed ({rc})", code=rc)
            return rc
        finally:
            self._free_slice(data_ptr, data_len)
            self._free_slice(desc_ptr, desc_len)
            self._free_slice(mime_ptr, mime_len)
            self._free_slice(name_ptr, name_len)

    def register_attachment(
        self,
        name: str,
        data: bytes | bytearray | memoryview | str | os.PathLike[str],
        *,
        mime_type: str = "",
        description: str = "",
        relationship: str = "data",
    ) -> int:
        """Persistently register an embedded file attachment (`/EmbeddedFiles` + `/AF`)."""
        att = _normalize_attachment(
            {
                "name": name,
                "data": data,
                "mime_type": mime_type,
                "description": description,
                "relationship": relationship,
            }
        )
        with self._lock:
            self._ensure_open()
            try:
                rc = self._register_attachment_on_handle(self._handle, att)
                self._registered_attachments.append(att)
                return rc
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during register_attachment: {exc}") from exc

    def clear_attachments(self) -> None:
        """Clear all persistently registered embedded file attachments from this engine."""
        with self._lock:
            self._ensure_open()
            try:
                rc = int(self._funcs["bloodpdf_clear_attachments"](self._store, self._handle))
                if rc < 0:
                    raise BloodPdfError(f"bloodpdf_clear_attachments failed ({rc})", code=rc)
                self._registered_attachments.clear()
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                self._registered_attachments.clear()
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during clear_attachments: {exc}") from exc

    def reset(self) -> None:
        """Reset this engine instance (clears registered fonts, images, attachments, output, and diagnostics)."""
        with self._lock:
            self._ensure_open()
            try:
                rc = int(self._funcs["bloodpdf_reset"](self._store, self._handle))
                if rc < 0:
                    raise BloodPdfError(f"bloodpdf_reset failed ({rc})", code=rc)
                self._registered_fonts.clear()
                self._registered_images.clear()
                self._registered_attachments.clear()
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                self._registered_fonts.clear()
                self._registered_images.clear()
                self._registered_attachments.clear()
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during reset: {exc}") from exc

    def render_detailed(
        self,
        html: str,
        *,
        css: str | Sequence[str] | None = None,
        page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None = None,
        landscape: bool = False,
        prefer_css_page_size: bool = True,
        scale: float = 1.0,
        tagged: bool = False,
        pdf_standard: str | None = None,
        attachments: Sequence[PdfAttachment | Mapping[str, Any]] | None = None,
        creation_date: str | None = None,
        lang: str | None = None,
        margin: float | int | str | Mapping[str, float | int | str] | Sequence[float | int | str] | None = None,
        fonts: Sequence[Mapping[str, Any]] | None = None,
        header_template: str | None = None,
        footer_template: str | None = None,
        measure_attr: str | None = None,
    ) -> RenderResult:
        """Render an HTML document to deterministic PDF 1.7 bytes with page count, timing, and warnings.

        ``header_template`` and ``footer_template`` are HTML printed in the top and bottom margin of
        every page, with the meaning Puppeteer and Playwright give them: elements with the class
        ``pageNumber``, ``totalPages`` or ``title`` are filled in for each page.

        ``measure_attr`` names an attribute, for example ``"data-measure"``. Every element that has it
        is listed in ``measurements`` of the result.
        """
        if not isinstance(html, str):
            raise TypeError("html must be a str")

        t0 = time.perf_counter()
        if css is None:
            extra_css = ""
        elif isinstance(css, str):
            extra_css = css
        else:
            extra_css = "\n".join(css)

        page_w, page_h = resolve_page_size(page_size)
        m_top, m_right, m_bottom, m_left = parse_margin(margin)
        eff_scale = _normalize_scale(scale)
        std_code = _normalize_pdf_standard(pdf_standard)
        render_flags = (
            (1 if landscape else 0)
            | (4 if tagged else 0)
            | ((std_code & 0xF) << 3)
            | (0 if prefer_css_page_size else 128)
        )
        per_call_atts = [_normalize_attachment(a) for a in attachments] if attachments else []
        eff_date = (creation_date or "").strip()
        eff_lang = (lang or "").strip()

        html_bytes = html.encode("utf-8")
        css_bytes = extra_css.encode("utf-8")
        has_page_templates = bool(header_template or footer_template)
        header_bytes = (header_template or "").encode("utf-8") if has_page_templates else b""
        footer_bytes = (footer_template or "").encode("utf-8") if has_page_templates else b""
        has_doc_options = bool(eff_date or eff_lang)
        date_bytes = eff_date.encode("utf-8") if has_doc_options else b""
        lang_bytes = eff_lang.encode("utf-8") if has_doc_options else b""
        measure_bytes = (measure_attr or "").strip().encode("utf-8")
        per_call_fonts = bool(fonts)

        with self._lock:
            self._ensure_open()
            handle = 0
            html_ptr = html_len = css_ptr = css_len = 0
            header_ptr = header_len = footer_ptr = footer_len = 0
            date_ptr = date_len = lang_ptr = lang_len = 0
            measure_ptr = measure_len = 0
            added_per_call_atts = False
            set_page_templates = False
            set_doc_options = False
            set_scale = False
            set_measure = False
            render_succeeded = False
            trapped = False
            try:
                handle = int(self._funcs["bloodpdf_create"](self._store)) if per_call_fonts else self._handle
                if handle == 0:
                    raise BloodPdfError("bloodpdf_create() failed for scoped render")

                if per_call_fonts and fonts is not None:
                    per_call_by_family: dict[str, list[Mapping[str, Any]]] = {}
                    per_call_face_keys: set[tuple[str, int, int]] = set()
                    for f in fonts:
                        key = _normalize_font_family(f.get("family") if isinstance(f, Mapping) else None)
                        if key:
                            per_call_by_family.setdefault(key, []).append(f)
                            pw = _normalize_weight(f.get("weight", 400))
                            pit = _normalize_italic(f.get("style", f.get("italic", False)))
                            per_call_face_keys.add((key, pw, pit))
                    emitted_families: set[str] = set()
                    deferred_shadowed: list[tuple[str, bytes, int, int]] = []
                    # Walk persistent fonts in registration order so persistent family priority
                    # (including default / generic fallback at index 0) is preserved, injecting
                    # matching per-call faces inline right before the family's first persistent
                    # face so per-call overrides win same-family/weight/style ties. Shadowed
                    # persistent faces (same family, weight, and style) are deferred to the end
                    # so active font IDs (and PDF subset tags) stay identical to a fresh CLI run
                    # while preserving missing-glyph fallback.
                    for fam, ttf_bytes, w, it in self._registered_fonts:
                        key = _normalize_font_family(fam)
                        if key and key in per_call_by_family and key not in emitted_families:
                            for pf in per_call_by_family[key]:
                                self._register_font_on_handle(
                                    handle,
                                    pf["family"],
                                    pf["data"],
                                    weight=pf.get("weight", 400),
                                    italic=pf.get("style", pf.get("italic", False)),
                                )
                            emitted_families.add(key)
                        if key and (key, w, it) in per_call_face_keys:
                            deferred_shadowed.append((fam, ttf_bytes, w, it))
                        else:
                            self._register_font_on_handle(
                                handle, fam, ttf_bytes, weight=w, italic=bool(it)
                            )
                    # Register remaining per-call fonts (new families not present persistently)
                    # in their original order after persistent fonts so they cannot hijack
                    # generic (`sans-serif`/`serif`/`monospace`) or default fallback.
                    for f in fonts:
                        key = _normalize_font_family(f.get("family") if isinstance(f, Mapping) else None)
                        if not key or key not in emitted_families:
                            self._register_font_on_handle(
                                handle,
                                f["family"],
                                f["data"],
                                weight=f.get("weight", 400),
                                italic=f.get("style", f.get("italic", False)),
                            )
                    for fam, ttf_bytes, w, it in deferred_shadowed:
                        self._register_font_on_handle(
                            handle, fam, ttf_bytes, weight=w, italic=bool(it)
                        )
                    for img_name, img_bytes in self._registered_images:
                        self._register_image_on_handle(handle, img_name, img_bytes)
                    for att in self._registered_attachments:
                        self._register_attachment_on_handle(handle, att)

                if per_call_atts:
                    added_per_call_atts = True
                    for att in per_call_atts:
                        self._register_attachment_on_handle(handle, att)

                html_ptr, html_len = self._write_bytes(html_bytes)
                css_ptr, css_len = self._write_bytes(css_bytes)

                if has_page_templates:
                    header_ptr, header_len = self._write_bytes(header_bytes)
                    footer_ptr, footer_len = self._write_bytes(footer_bytes)
                    set_page_templates = True
                    rc = int(
                        self._funcs["bloodpdf_set_page_templates"](
                            self._store, handle, header_ptr, header_len, footer_ptr, footer_len
                        )
                    )
                    if rc < 0:
                        raise BloodPdfError(f"bloodpdf_set_page_templates failed ({rc})", code=rc)

                if has_doc_options:
                    date_ptr, date_len = self._write_bytes(date_bytes)
                    lang_ptr, lang_len = self._write_bytes(lang_bytes)
                    set_doc_options = True
                    rc = int(
                        self._funcs["bloodpdf_set_document_options"](
                            self._store, handle, date_ptr, date_len, lang_ptr, lang_len
                        )
                    )
                    if rc < 0:
                        raise BloodPdfError(f"bloodpdf_set_document_options failed ({rc})", code=rc)

                if eff_scale != 1.0:
                    if "bloodpdf_set_scale" not in self._funcs:
                        raise BloodPdfError("Loaded bloodpdf.wasm does not export bloodpdf_set_scale")
                    set_scale = True
                    rc = int(self._funcs["bloodpdf_set_scale"](self._store, handle, eff_scale))
                    if rc < 0:
                        err_msg = self._read_error(handle)
                        raise BloodPdfError(err_msg or f"bloodpdf_set_scale failed ({rc})", code=rc)

                if measure_bytes:
                    if "bloodpdf_set_measure_attr" not in self._funcs:
                        raise BloodPdfError("Loaded bloodpdf.wasm does not export bloodpdf_set_measure_attr")
                    measure_ptr, measure_len = self._write_bytes(measure_bytes)
                    set_measure = True
                    rc = int(self._funcs["bloodpdf_set_measure_attr"](self._store, handle, measure_ptr, measure_len))
                    if rc < 0:
                        raise BloodPdfError(f"bloodpdf_set_measure_attr failed ({rc})", code=rc)

                rc = int(
                    self._funcs["bloodpdf_render"](
                        self._store,
                        handle,
                        html_ptr,
                        html_len,
                        css_ptr,
                        css_len,
                        page_w,
                        page_h,
                        m_top,
                        m_right,
                        m_bottom,
                        m_left,
                        render_flags,
                    )
                )
                if rc < 0:
                    err_msg = self._read_error(handle)
                    err_warnings = self._read_warnings(handle)
                    raise BloodPdfError(
                        err_msg or f"bloodpdf_render failed ({rc})",
                        code=rc,
                        warnings=err_warnings,
                    )
                render_succeeded = True

                out_len = int(self._funcs["bloodpdf_output_len"](self._store, handle)) & 0xFFFFFFFF
                page_count = int(self._funcs["bloodpdf_page_count"](self._store, handle)) & 0xFFFFFFFF
                warnings = self._read_warnings(handle)
                measurements = self._read_measurements(handle) if measure_bytes else []

                if out_len > 0:
                    out_ptr = int(self._funcs["blood_alloc"](self._store, out_len, 16)) & 0xFFFFFFFF
                    if out_ptr == 0:
                        raise BloodPdfError(f"Wasm blood_alloc({out_len}) failed for PDF output")
                    copy_trapped = False
                    try:
                        copied = int(self._funcs["bloodpdf_copy_output"](self._store, handle, out_ptr, out_len))
                        if copied < 0:
                            raise BloodPdfError(f"bloodpdf_copy_output failed ({copied})", code=copied)
                        pdf_bytes = bytes(self._memory.read(self._store, out_ptr, out_ptr + copied))
                    except (wasmtime.Trap, wasmtime.WasmtimeError):
                        copy_trapped = True
                        raise
                    finally:
                        if not copy_trapped:
                            self._funcs["blood_free"](self._store, out_ptr, out_len)
                else:
                    pdf_bytes = b""

                self._funcs["bloodpdf_free_output"](self._store, handle)
                render_ms = max(0.0, (time.perf_counter() - t0) * 1000.0)
                return RenderResult(
                    pdf=pdf_bytes,
                    page_count=page_count,
                    render_ms=render_ms,
                    warnings=warnings,
                    measurements=measurements,
                )
            except (wasmtime.Trap, wasmtime.WasmtimeError) as exc:
                trapped = True
                self._recover_from_trap()
                raise BloodPdfError(f"Wasm runtime error during render: {exc}") from exc
            finally:
                if not trapped:
                    try:
                        self._free_slice(measure_ptr, measure_len)
                        self._free_slice(lang_ptr, lang_len)
                        self._free_slice(date_ptr, date_len)
                        self._free_slice(footer_ptr, footer_len)
                        self._free_slice(header_ptr, header_len)
                        self._free_slice(css_ptr, css_len)
                        self._free_slice(html_ptr, html_len)
                        if per_call_fonts and handle != 0:
                            self._funcs["bloodpdf_destroy"](self._store, handle)
                        elif handle != 0:
                            if not render_succeeded:
                                if set_page_templates:
                                    self._funcs["bloodpdf_set_page_templates"](self._store, handle, 0, 0, 0, 0)
                                if set_doc_options:
                                    self._funcs["bloodpdf_set_document_options"](self._store, handle, 0, 0, 0, 0)
                                if set_scale and "bloodpdf_set_scale" in self._funcs:
                                    self._funcs["bloodpdf_set_scale"](self._store, handle, 1.0)
                                if set_measure:
                                    self._funcs["bloodpdf_set_measure_attr"](self._store, handle, 0, 0)
                            if added_per_call_atts:
                                self._funcs["bloodpdf_clear_attachments"](self._store, handle)
                                for att in self._registered_attachments:
                                    self._register_attachment_on_handle(handle, att)
                    except Exception:
                        # Any failure/trap during cleanup triggers a clean Wasm re-instantiation
                        # so no per-call templates, options, or attachments can ever leak.
                        self._recover_from_trap()

    def render(
        self,
        html: str,
        *,
        css: str | Sequence[str] | None = None,
        page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None = None,
        landscape: bool = False,
        prefer_css_page_size: bool = True,
        scale: float = 1.0,
        tagged: bool = False,
        pdf_standard: str | None = None,
        attachments: Sequence[PdfAttachment | Mapping[str, Any]] | None = None,
        creation_date: str | None = None,
        lang: str | None = None,
        margin: float | int | str | Mapping[str, float | int | str] | Sequence[float | int | str] | None = None,
        fonts: Sequence[Mapping[str, Any]] | None = None,
        header_template: str | None = None,
        footer_template: str | None = None,
    ) -> bytes:
        """Render an HTML document directly to deterministic PDF 1.7 bytes."""
        return self.render_detailed(
            html,
            css=css,
            page_size=page_size,
            landscape=landscape,
            prefer_css_page_size=prefer_css_page_size,
            scale=scale,
            tagged=tagged,
            pdf_standard=pdf_standard,
            attachments=attachments,
            creation_date=creation_date,
            lang=lang,
            margin=margin,
            fonts=fonts,
            header_template=header_template,
            footer_template=footer_template,
        ).pdf


_default_engine_lock = threading.Lock()
_default_engine: Engine | None = None


def _get_default_engine() -> Engine:
    global _default_engine
    with _default_engine_lock:
        if _default_engine is None:
            _default_engine = Engine()
        return _default_engine


def render_detailed(
    html: str,
    *,
    css: str | Sequence[str] | None = None,
    page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None = None,
    landscape: bool = False,
    scale: float = 1.0,
    tagged: bool = False,
    pdf_standard: str | None = None,
    attachments: Sequence[PdfAttachment | Mapping[str, Any]] | None = None,
    creation_date: str | None = None,
    lang: str | None = None,
    margin: float | int | str | Mapping[str, float | int | str] | Sequence[float | int | str] | None = None,
    fonts: Sequence[Mapping[str, Any]] | None = None,
    header_template: str | None = None,
    footer_template: str | None = None,
    measure_attr: str | None = None,
    wasm_path: str | os.PathLike[str] | None = None,
    wasm_bytes: bytes | bytearray | memoryview | None = None,
) -> RenderResult:
    """Convenience helper: render HTML to a :class:`RenderResult` using a cached default :class:`Engine`."""
    if wasm_path is not None or wasm_bytes is not None:
        with Engine(wasm_path=wasm_path, wasm_bytes=wasm_bytes) as eng:
            return eng.render_detailed(
                html,
                css=css,
                page_size=page_size,
                landscape=landscape,
                scale=scale,
                tagged=tagged,
                pdf_standard=pdf_standard,
                attachments=attachments,
                creation_date=creation_date,
                lang=lang,
                margin=margin,
                fonts=fonts,
                header_template=header_template,
                footer_template=footer_template,
                measure_attr=measure_attr,
            )
    return _get_default_engine().render_detailed(
        html,
        css=css,
        page_size=page_size,
        landscape=landscape,
        scale=scale,
        tagged=tagged,
        pdf_standard=pdf_standard,
        attachments=attachments,
        creation_date=creation_date,
        lang=lang,
        margin=margin,
        fonts=fonts,
        header_template=header_template,
        footer_template=footer_template,
        measure_attr=measure_attr,
    )


def render(
    html: str,
    *,
    css: str | Sequence[str] | None = None,
    page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None = None,
    landscape: bool = False,
    scale: float = 1.0,
    tagged: bool = False,
    pdf_standard: str | None = None,
    attachments: Sequence[PdfAttachment | Mapping[str, Any]] | None = None,
    creation_date: str | None = None,
    lang: str | None = None,
    margin: float | int | str | Mapping[str, float | int | str] | Sequence[float | int | str] | None = None,
    fonts: Sequence[Mapping[str, Any]] | None = None,
    header_template: str | None = None,
    footer_template: str | None = None,
    wasm_path: str | os.PathLike[str] | None = None,
    wasm_bytes: bytes | bytearray | memoryview | None = None,
) -> bytes:
    """Convenience helper: render HTML directly to deterministic PDF 1.7 bytes."""
    return render_detailed(
        html,
        css=css,
        page_size=page_size,
        landscape=landscape,
        scale=scale,
        tagged=tagged,
        pdf_standard=pdf_standard,
        attachments=attachments,
        creation_date=creation_date,
        lang=lang,
        margin=margin,
        fonts=fonts,
        header_template=header_template,
        footer_template=footer_template,
        wasm_path=wasm_path,
        wasm_bytes=wasm_bytes,
    ).pdf
