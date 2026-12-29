"""bloodpdf — Pure-Blood, zero-import WebAssembly HTML5/CSS3-to-PDF 1.7 engine for Python."""

from __future__ import annotations

import math
import os
import re
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import wasmtime

__all__ = [
    "BloodPdfError",
    "Engine",
    "PAGE_SIZES",
    "RenderResult",
    "parse_length_pt",
    "parse_margin",
    "render",
    "render_detailed",
    "resolve_page_size",
]

__version__ = "1.3.0"

PAGE_SIZES: dict[str, tuple[float, float]] = {
    "A4": (595.28, 841.89),
    "Letter": (612.0, 792.0),
    "Legal": (612.0, 1008.0),
    "A3": (841.89, 1190.55),
    "A5": (419.53, 595.28),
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
class RenderResult:
    """Detailed result returned by :meth:`Engine.render_detailed` and :func:`render_detailed`."""

    pdf: bytes
    page_count: int
    render_ms: float
    warnings: list[str]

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
        raise ValueError(
            f'Unsupported page_size: "{page_size}" (expected A4, Letter, Legal, A3, A5, or (width, height))'
        )
    if isinstance(page_size, Mapping):
        if "width" not in page_size or "height" not in page_size:
            raise ValueError('page_size mapping must include "width" and "height"')
        return (parse_length_pt(page_size["width"]), parse_length_pt(page_size["height"]))
    if isinstance(page_size, Sequence) and len(page_size) == 2:
        return (parse_length_pt(page_size[0]), parse_length_pt(page_size[1]))
    raise TypeError(f"Invalid page_size option: {page_size!r}")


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


def _normalize_italic(italic: bool | str | None) -> int:
    if isinstance(italic, bool):
        return 1 if italic else 0
    if isinstance(italic, str):
        return 1 if italic.strip().lower() in ("italic", "oblique") else 0
    return 0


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

        ctors = exports.get("__wasm_call_ctors")
        if isinstance(ctors, wasmtime.Func):
            ctors(self._store)

        self._abi_version = int(self._funcs["bloodpdf_abi_version"](self._store)) & 0xFFFFFFFF
        self._handle = int(self._funcs["bloodpdf_create"](self._store))
        if self._handle == 0:
            raise BloodPdfError("bloodpdf_create() failed to allocate engine handle")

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

        fam_ptr, fam_len = self._write_bytes(fam_bytes)
        data_ptr, data_len = self._write_bytes(ttf_bytes)
        try:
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
        with self._lock:
            self._ensure_open()
            return self._register_font_on_handle(self._handle, family, data, weight=weight, italic=italic)

    def clear_fonts(self) -> None:
        """Remove all persistently registered custom fonts from this engine instance."""
        with self._lock:
            self._ensure_open()
            rc = int(self._funcs["bloodpdf_clear_fonts"](self._store, self._handle))
            if rc < 0:
                raise BloodPdfError(f"bloodpdf_clear_fonts failed ({rc})", code=rc)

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

        name_bytes = name.strip().encode("utf-8")
        with self._lock:
            self._ensure_open()
            name_ptr, name_len = self._write_bytes(name_bytes)
            data_ptr, data_len = self._write_bytes(img_bytes)
            try:
                rc = int(
                    self._funcs["bloodpdf_register_image"](
                        self._store,
                        self._handle,
                        name_ptr,
                        name_len,
                        data_ptr,
                        data_len,
                    )
                )
                if rc < 0:
                    msg = self._read_error(self._handle)
                    raise BloodPdfError(msg or f"bloodpdf_register_image failed ({rc})", code=rc)
                return rc
            finally:
                self._free_slice(data_ptr, data_len)
                self._free_slice(name_ptr, name_len)

    def clear_images(self) -> None:
        """Clear all registered named images and cached decoded image streams from this engine."""
        with self._lock:
            self._ensure_open()
            rc = int(self._funcs["bloodpdf_clear_images"](self._store, self._handle))
            if rc < 0:
                raise BloodPdfError(f"bloodpdf_clear_images failed ({rc})", code=rc)

    def reset(self) -> None:
        """Reset this engine instance (clears registered fonts, cached output, and diagnostics)."""
        with self._lock:
            self._ensure_open()
            rc = int(self._funcs["bloodpdf_reset"](self._store, self._handle))
            if rc < 0:
                raise BloodPdfError(f"bloodpdf_reset failed ({rc})", code=rc)

    def render_detailed(
        self,
        html: str,
        *,
        css: str | Sequence[str] | None = None,
        page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None = None,
        landscape: bool = False,
        tagged: bool = False,
        margin: float | int | str | Mapping[str, float | int | str] | Sequence[float | int | str] | None = None,
        fonts: Sequence[Mapping[str, Any]] | None = None,
        header_template: str | None = None,
        footer_template: str | None = None,
    ) -> RenderResult:
        """Render an HTML document to deterministic PDF 1.7 bytes with page count, timing, and warnings.

        ``header_template`` and ``footer_template`` are HTML printed in the top and bottom margin of
        every page, with the meaning Puppeteer and Playwright give them: elements with the class
        ``pageNumber``, ``totalPages`` or ``title`` are filled in for each page.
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
        render_flags = (1 if landscape else 0) | (4 if tagged else 0)

        html_bytes = html.encode("utf-8")
        css_bytes = extra_css.encode("utf-8")
        per_call_fonts = bool(fonts)

        with self._lock:
            self._ensure_open()
            handle = int(self._funcs["bloodpdf_create"](self._store)) if per_call_fonts else self._handle
            if handle == 0:
                raise BloodPdfError("bloodpdf_create() failed for scoped render")

            html_ptr = html_len = css_ptr = css_len = 0
            header_ptr = header_len = footer_ptr = footer_len = 0
            try:
                if per_call_fonts and fonts is not None:
                    for f in fonts:
                        self._register_font_on_handle(
                            handle,
                            f["family"],
                            f["data"],
                            weight=f.get("weight", 400),
                            italic=f.get("style", f.get("italic", False)),
                        )

                html_ptr, html_len = self._write_bytes(html_bytes)
                css_ptr, css_len = self._write_bytes(css_bytes)

                if header_template or footer_template:
                    header_ptr, header_len = self._write_bytes((header_template or "").encode("utf-8"))
                    footer_ptr, footer_len = self._write_bytes((footer_template or "").encode("utf-8"))
                    rc = int(
                        self._funcs["bloodpdf_set_page_templates"](
                            self._store, handle, header_ptr, header_len, footer_ptr, footer_len
                        )
                    )
                    if rc < 0:
                        raise BloodPdfError(f"bloodpdf_set_page_templates failed ({rc})", code=rc)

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

                out_len = int(self._funcs["bloodpdf_output_len"](self._store, handle)) & 0xFFFFFFFF
                page_count = int(self._funcs["bloodpdf_page_count"](self._store, handle)) & 0xFFFFFFFF
                warnings = self._read_warnings(handle)

                if out_len > 0:
                    out_ptr = int(self._funcs["blood_alloc"](self._store, out_len, 16)) & 0xFFFFFFFF
                    if out_ptr == 0:
                        raise BloodPdfError(f"Wasm blood_alloc({out_len}) failed for PDF output")
                    try:
                        copied = int(self._funcs["bloodpdf_copy_output"](self._store, handle, out_ptr, out_len))
                        if copied < 0:
                            raise BloodPdfError(f"bloodpdf_copy_output failed ({copied})", code=copied)
                        pdf_bytes = bytes(self._memory.read(self._store, out_ptr, out_ptr + copied))
                    finally:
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
                )
            finally:
                self._free_slice(footer_ptr, footer_len)
                self._free_slice(header_ptr, header_len)
                self._free_slice(css_ptr, css_len)
                self._free_slice(html_ptr, html_len)
                if per_call_fonts and handle != 0:
                    self._funcs["bloodpdf_destroy"](self._store, handle)

    def render(
        self,
        html: str,
        *,
        css: str | Sequence[str] | None = None,
        page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None = None,
        landscape: bool = False,
        tagged: bool = False,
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
            tagged=tagged,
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
    tagged: bool = False,
    margin: float | int | str | Mapping[str, float | int | str] | Sequence[float | int | str] | None = None,
    fonts: Sequence[Mapping[str, Any]] | None = None,
    header_template: str | None = None,
    footer_template: str | None = None,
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
                tagged=tagged,
                margin=margin,
                fonts=fonts,
                header_template=header_template,
                footer_template=footer_template,
            )
    return _get_default_engine().render_detailed(
        html,
        css=css,
        page_size=page_size,
        landscape=landscape,
        tagged=tagged,
        margin=margin,
        fonts=fonts,
        header_template=header_template,
        footer_template=footer_template,
    )


def render(
    html: str,
    *,
    css: str | Sequence[str] | None = None,
    page_size: str | tuple[float | int | str, float | int | str] | Mapping[str, float | int | str] | None = None,
    landscape: bool = False,
    tagged: bool = False,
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
        tagged=tagged,
        margin=margin,
        fonts=fonts,
        header_template=header_template,
        footer_template=footer_template,
        wasm_path=wasm_path,
        wasm_bytes=wasm_bytes,
    ).pdf
