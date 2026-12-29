from __future__ import annotations

import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SDK_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = SDK_ROOT.parent.parent
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

import bloodpdf  # noqa: E402


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class BloodPdfPythonTests(unittest.TestCase):
    def assertValidPdf17(self, pdf: bytes) -> None:
        self.assertGreater(len(pdf), 0)
        self.assertTrue(pdf.startswith(b"%PDF-1.7"), "PDF must start with %PDF-1.7")
        self.assertIn(b"%%EOF", pdf[-64:])
        self.assertIn(b"xref\n", pdf)
        self.assertIn(b"startxref\n", pdf)

    def _font_path(self, filename: str) -> Path:
        path = REPO_ROOT / "web" / "fonts" / filename
        self.assertTrue(path.is_file(), f"Missing font fixture: {path}")
        return path

    def _native_cli_path(self) -> Path:
        candidates = (
            [REPO_ROOT / "dist" / "bloodpdf.exe", REPO_ROOT / "dist" / "bloodpdf"]
            if os.name == "nt" or sys.platform == "win32"
            else [REPO_ROOT / "dist" / "bloodpdf"]
        )
        for candidate in candidates:
            if candidate.is_file():
                return candidate
        return candidates[0]

    def _render_via_native_cli(self, html: str, *extra_args: str) -> bytes:
        cli = self._native_cli_path()
        self.assertTrue(cli.is_file(), f"Missing native CLI: {cli}")
        proc = subprocess.run(
            [str(cli), "--stdin", "-o", "-", *extra_args],
            input=html.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"Native CLI failed: {proc.stderr.decode('utf-8', 'replace')}")
        return proc.stdout

    def test_zero_import_engine_init(self) -> None:
        with bloodpdf.Engine() as engine:
            self.assertEqual(engine.abi_version, 1)
            self.assertEqual(engine.imports, [])
            self.assertGreater(engine.wasm_bytes_length, 500_000)

    def test_simple_html_and_top_level_helpers(self) -> None:
        html = "<h1>Hello from bloodpdf Python</h1><p>Deterministic PDF 1.7</p>"
        res = bloodpdf.render_detailed(
            html,
            css="h1 { color: #b91c1c; }",
            page_size="A4",
            margin="15mm",
        )
        self.assertValidPdf17(res.pdf)
        self.assertEqual(res.page_count, 1)
        self.assertEqual(res.bytes, len(res.pdf))
        self.assertGreaterEqual(res.render_ms, 0.0)

        direct = bloodpdf.render(
            html,
            css="h1 { color: #b91c1c; }",
            page_size="A4",
            margin="15mm",
        )
        self.assertEqual(sha256_hex(res.pdf), sha256_hex(direct))

    def test_utf8_ttf_font_registration_and_lifecycle(self) -> None:
        with bloodpdf.Engine() as engine:
            c1 = engine.register_font(
                "IBM Plex Sans",
                self._font_path("IBMPlexSans-Regular.ttf").read_bytes(),
                weight=400,
                italic=False,
            )
            c2 = engine.register_font(
                "IBM Plex Sans",
                self._font_path("IBMPlexSans-Bold.ttf").read_bytes(),
                weight=700,
                italic=False,
            )
            c3 = engine.register_font(
                "IBM Plex Sans",
                self._font_path("IBMPlexSans-Italic.ttf").read_bytes(),
                weight=400,
                italic=True,
            )
            self.assertEqual((c1, c2, c3), (1, 2, 3))

            html = """<!doctype html>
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
            </html>"""

            res = engine.render_detailed(html, page_size="A4", margin="15mm")
            self.assertValidPdf17(res.pdf)
            self.assertEqual(res.page_count, 1)
            self.assertIn(b"/Subtype /Type0", res.pdf)
            self.assertIn(b"/ToUnicode", res.pdf)

            engine.clear_fonts()
            engine.reset()
            after_reset = engine.render("<p>After reset</p>")
            self.assertValidPdf17(after_reset)

        with self.assertRaises(bloodpdf.BloodPdfError):
            engine.render("<p>Closed engine</p>")

    def test_multipage_table(self) -> None:
        rows = "".join(
            f"<tr><td>Row {i:03d}</td><td>Region {(i % 4) + 1}</td><td>${i * 125}.00</td></tr>"
            for i in range(1, 91)
        )
        html = f"""<!doctype html>
        <html>
        <head>
          <style>
            table {{ width: 100%; border-collapse: collapse; font-size: 10pt; }}
            th, td {{ border: 1px solid #cbd5e1; padding: 6pt 8pt; text-align: left; }}
            thead th {{ background: #0f172a; color: #ffffff; }}
          </style>
        </head>
        <body>
          <h1>Multi-Page Ledger</h1>
          <table>
            <thead><tr><th>Item</th><th>Region</th><th>Amount</th></tr></thead>
            <tbody>{rows}</tbody>
          </table>
        </body>
        </html>"""

        with bloodpdf.Engine() as engine:
            res = engine.render_detailed(html, page_size="A4", margin="15mm")
            self.assertValidPdf17(res.pdf)
            self.assertGreaterEqual(res.page_count, 3)

    def test_landscape_and_page_size(self) -> None:
        pdf = bloodpdf.render(
            "<p>Landscape Letter</p>",
            page_size="Letter",
            landscape=True,
            margin="36pt 54pt",
        )
        self.assertValidPdf17(pdf)
        self.assertIn(b"/MediaBox [0 0 792 612]", pdf)

    def test_tagging_is_per_render(self) -> None:
        html = "<h1>Report</h1><p>Summary</p>"
        with bloodpdf.Engine() as engine:
            plain = engine.render(html)
            tagged = engine.render(html, tagged=True)
            for marker in (b"/StructTreeRoot", b"/MarkInfo"):
                self.assertNotIn(marker, plain)
                self.assertIn(marker, tagged)
            self.assertEqual(engine.render(html), plain)
            self.assertEqual(bloodpdf.render(html, tagged=True), tagged)

    def test_header_and_footer_templates_print_for_one_render_only(self) -> None:
        html = "<p>Body</p>"
        with bloodpdf.Engine() as engine:
            plain = engine.render(html)
            templated = engine.render(
                html,
                header_template='<div style="font-size:9pt">Header</div>',
                footer_template='<div style="font-size:9pt">Page <span class="pageNumber"></span></div>',
            )
            self.assertValidPdf17(templated)
            self.assertGreater(len(templated), len(plain))
            self.assertEqual(engine.render(html), plain)

    def test_native_cli_path_supports_windows_exe(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            dist = fake_root / "dist"
            dist.mkdir()
            exe_path = dist / "bloodpdf.exe"
            exe_path.write_bytes(b"")
            with mock.patch.object(sys.modules[__name__], "REPO_ROOT", fake_root):
                with mock.patch.object(os, "name", "nt"):
                    self.assertEqual(self._native_cli_path(), exe_path)

    def test_exact_sha256_bit_identical_with_native_cli(self) -> None:
        html = """<!doctype html>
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
        </html>"""

        regular = self._font_path("IBMPlexSans-Regular.ttf")
        bold = self._font_path("IBMPlexSans-Bold.ttf")

        with bloodpdf.Engine() as engine:
            engine.register_font("IBM Plex Sans", regular.read_bytes(), weight=400, italic=False)
            engine.register_font("IBM Plex Sans", bold.read_bytes(), weight=700, italic=False)
            sdk_pdf = engine.render(html, page_size="A4", margin="15mm")

        cli_pdf = self._render_via_native_cli(
            html,
            "--page-size",
            "A4",
            "--margin",
            "15mm",
            "--font",
            f"IBM Plex Sans={regular}",
            "--font",
            f"IBM Plex Sans={bold}",
        )

        self.assertValidPdf17(sdk_pdf)
        self.assertValidPdf17(cli_pdf)
        self.assertEqual(len(sdk_pdf), len(cli_pdf))
        self.assertEqual(sha256_hex(sdk_pdf), sha256_hex(cli_pdf))


if __name__ == "__main__":
    unittest.main()
