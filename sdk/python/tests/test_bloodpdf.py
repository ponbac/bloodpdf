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

        # Puppeteer formats + custom W,H + prefer_css_page_size (GH #99, #100)
        with bloodpdf.Engine() as engine:
            tabloid = engine.render("<p>Tabloid</p>", page_size="Tabloid")
            self.assertIn(b"/MediaBox [0 0 792 1224]", tabloid)
            ledger = engine.render("<p>Ledger</p>", page_size="Ledger")
            self.assertIn(b"/MediaBox [0 0 1224 792]", ledger)
            a6 = engine.render("<p>A6</p>", page_size="A6")
            self.assertIn(b"/MediaBox [0 0 298.08 420]", a6)
            custom = engine.render("<p>Label</p>", page_size="100mm,50mm")
            self.assertIn(b"/MediaBox [0 0 283.92 142.08]", custom)
            cli_custom = self._render_via_native_cli("<p>Label</p>", "--page-size", "100mm,50mm")
            self.assertEqual(sha256_hex(custom), sha256_hex(cli_custom))

            css_html = "<!doctype html><style>@page { size: 50mm 100mm }</style><p>Hi</p>"
            css_wins = engine.render(css_html, page_size="A4")
            self.assertIn(b"/MediaBox [0 0 142.08 282.96]", css_wins)
            opt_wins = engine.render(css_html, page_size="A4", prefer_css_page_size=False)
            self.assertIn(b"/MediaBox [0 0 595.92 841.92]", opt_wins)
            cli_opt = self._render_via_native_cli(
                css_html, "--page-size", "A4", "--no-prefer-css-page-size"
            )
            self.assertEqual(sha256_hex(opt_wins), sha256_hex(cli_opt))

    def test_invalid_margin_lengths_are_rejected(self) -> None:
        # Mirrors the JS SDK checks for parseLengthPt('15em') and parseLengthPt('not-a-length').
        for bad in ("15em", "not-a-length"):
            with self.subTest(length=bad):
                with self.assertRaisesRegex(ValueError, "Invalid CSS length"):
                    bloodpdf.parse_length_pt(bad)
                with self.assertRaisesRegex(ValueError, "Invalid CSS length"):
                    bloodpdf.parse_margin(bad)

        with self.assertRaisesRegex(ValueError, "Invalid CSS length"):
            bloodpdf.render("<p>Hello</p>", margin="15em")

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

    def test_registered_fonts_stay_available_with_per_call_fonts(self) -> None:
        sans = self._font_path("IBMPlexSans-Regular.ttf").read_bytes()
        mono = self._font_path("IBMPlexMono-Regular.ttf").read_bytes()
        per_call = [{"family": "Code", "data": mono}, {"family": "Shared", "data": mono}]

        with bloodpdf.Engine() as engine:
            engine.register_font("Body", sans)
            engine.register_font("Shared", sans)

            def uses_sans(family: str, fonts: list[dict[str, object]] | None = None) -> bool:
                pdf = engine.render(f"<p style=\"font-family:'{family}'\">Text</p>", fonts=fonts)
                self.assertNotEqual(b"IBMPlexSans" in pdf, b"IBMPlexMono" in pdf)
                return b"IBMPlexSans" in pdf

            self.assertTrue(uses_sans("Body", per_call))
            self.assertFalse(uses_sans("Code", per_call))
            # The font of the call wins, and only for that call.
            self.assertFalse(uses_sans("Shared", per_call))
            self.assertTrue(uses_sans("Shared"))

    def test_persistent_italic_font_stays_italic_with_per_call_fonts(self) -> None:
        sans = self._font_path("IBMPlexSans-Regular.ttf").read_bytes()
        sans_italic = self._font_path("IBMPlexSans-Italic.ttf").read_bytes()
        mono = self._font_path("IBMPlexMono-Regular.ttf").read_bytes()

        with bloodpdf.Engine() as engine:
            engine.register_font("IBM Plex Sans", sans, weight=400, italic=False)
            engine.register_font("IBM Plex Sans", sans_italic, weight=400, italic=True)

            html = "<p style=\"font-family:'IBM Plex Sans',sans-serif\">Regular <em>Italic</em></p>"
            baseline = engine.render(html)
            with_per_call = engine.render(html, fonts=[{"family": "CustomBadge", "data": mono}])

            self.assertIn(b"IBMPlexSans-Italic", baseline)
            self.assertIn(b"IBMPlexSans-Italic", with_per_call)
            self.assertNotIn(b"IBMPlexMono", with_per_call)

    def test_per_call_fonts_do_not_hijack_generic_or_default_fallback(self) -> None:
        sans = self._font_path("IBMPlexSans-Regular.ttf").read_bytes()
        sans_bold = self._font_path("IBMPlexSans-Bold.ttf").read_bytes()
        sans_italic = self._font_path("IBMPlexSans-Italic.ttf").read_bytes()
        mono = self._font_path("IBMPlexMono-Regular.ttf").read_bytes()
        per_call = [
            # Proportional (non-mono) unrelated per-call font must not hijack sans-serif/default fallback.
            {"family": "CustomBadge", "weight": 400, "italic": False, "data": sans_italic},
            {"family": "Shared", "weight": 400, "italic": False, "data": mono},
        ]

        with bloodpdf.Engine() as engine:
            engine.register_font("IBM Plex Sans", sans, weight=400, italic=False)
            engine.register_font("Shared", sans, weight=400, italic=False)
            engine.register_font("Shared", sans_bold, weight=700, italic=False)

            # Unrelated per-call font must NOT hijack `sans-serif` or default unstyled body text.
            generic_pdf = engine.render('<p style="font-family:sans-serif">Generic sans</p>', fonts=per_call)
            self.assertIn(b"IBMPlexSans", generic_pdf)
            self.assertNotIn(b"IBMPlexSans-Italic", generic_pdf)
            self.assertNotIn(b"IBMPlexMono", generic_pdf)

            default_pdf = engine.render("<p>Default body</p>", fonts=per_call)
            self.assertIn(b"IBMPlexSans", default_pdf)
            self.assertNotIn(b"IBMPlexSans-Italic", default_pdf)
            self.assertNotIn(b"IBMPlexMono", default_pdf)

            # Per-call font is still selectable, same-family normal overrides, and persistent bold stays available.
            badge_pdf = engine.render("<p style=\"font-family:'CustomBadge'\">Badge</p>", fonts=per_call)
            self.assertIn(b"IBMPlexSans-Italic", badge_pdf)

            shared_pdf = engine.render("<p style=\"font-family:'Shared'\">Override</p>", fonts=per_call)
            self.assertIn(b"IBMPlexMono", shared_pdf)
            self.assertNotIn(b"IBMPlexSans", shared_pdf)

            shared_bold_pdf = engine.render(
                "<p style=\"font-family:'Shared';font-weight:700\">Bold</p>", fonts=per_call
            )
            self.assertIn(b"IBMPlexSans-Bold", shared_bold_pdf)
            self.assertNotIn(b"IBMPlexMono", shared_bold_pdf)

    def test_primary_persistent_font_not_demoted_behind_secondary_on_per_call_override(self) -> None:
        sans_reg = self._font_path("IBMPlexSans-Regular.ttf").read_bytes()
        sans_bold = self._font_path("IBMPlexSans-Bold.ttf").read_bytes()
        sans_italic = self._font_path("IBMPlexSans-Italic.ttf").read_bytes()

        with bloodpdf.Engine() as eng:
            eng.register_font("PrimarySans", sans_reg, weight=400)
            eng.register_font("SecondarySans", sans_italic, weight=400)

            pdf_400 = eng.render(
                "<p>Hello World</p>",
                fonts=[{"family": "PrimarySans", "weight": 400, "data": sans_bold}],
            )
            self.assertIn(b"IBMPlexSans-Bold", pdf_400)
            self.assertNotIn(b"IBMPlexSans-Italic", pdf_400)

            pdf_700 = eng.render(
                "<p>Hello World</p>",
                fonts=[{"family": "PrimarySans", "weight": 700, "data": sans_bold}],
            )
            self.assertNotIn(b"IBMPlexSans-Italic", pdf_700)

    def test_quoted_family_name_matches_per_call_override(self) -> None:
        sans_reg = self._font_path("IBMPlexSans-Regular.ttf").read_bytes()
        sans_bold = self._font_path("IBMPlexSans-Bold.ttf").read_bytes()

        with bloodpdf.Engine() as eng:
            eng.register_font('"Brand"', sans_reg, weight=400)
            pdf = eng.render(
                '<p style="font-family: Brand">Hello World</p>',
                fonts=[{"family": "Brand", "weight": 400, "data": sans_bold}],
            )
            self.assertIn(b"IBMPlexSans-Bold", pdf)

        with bloodpdf.Engine() as eng:
            eng.register_font("Brand", sans_reg, weight=400)
            pdf = eng.render(
                '<p style="font-family: Brand">Hello World</p>',
                fonts=[{"family": "'Brand'", "weight": 400, "data": sans_bold}],
            )
            self.assertIn(b"IBMPlexSans-Bold", pdf)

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

    def test_pdfa3a_facturx_and_pdfua1_match_native_cli(self) -> None:
        html = """<!doctype html><html lang="en-US"><head><title>Invoice 2026</title></head>
        <body style="font-family:'IBM Plex Sans',sans-serif">
        <h1>Invoice</h1><p>Visit <a href="https://example.org">site</a>.</p></body></html>"""
        regular = self._font_path("IBMPlexSans-Regular.ttf")
        xml_bytes = b'<?xml version="1.0" encoding="UTF-8"?><Invoice><ID>2026</ID></Invoice>'

        with bloodpdf.Engine() as engine:
            engine.register_font("IBM Plex Sans", regular.read_bytes(), weight=400, italic=False)
            res = engine.render_detailed(
                html,
                pdf_standard="pdfa-3a",
                creation_date="2026-04-01T08:30:00Z",
                attachments=[
                    bloodpdf.PdfAttachment(
                        name="factur-x.xml",
                        data=xml_bytes,
                        mime_type="text/xml",
                        description="factur-x.xml",
                        relationship="alternative",
                    )
                ],
            )
            self.assertValidPdf17(res.pdf)
            self.assertEqual(res.warnings, [])
            text = res.pdf.decode("latin1")
            for marker in (
                "/GTS_PDFA1",
                "<pdfaid:part>3</pdfaid:part>",
                "<pdfaid:conformance>A</pdfaid:conformance>",
                "/AFRelationship /Alternative",
                "/EmbeddedFiles",
                "/AF [",
                "/StructTreeRoot",
                "/ID [<",
            ):
                self.assertIn(marker, text)

            # Verify exact SHA-256 parity with native CLI!
            with tempfile.NamedTemporaryFile(suffix=".xml", delete=False) as tf:
                tf.write(xml_bytes)
                xml_path = tf.name
            try:
                cli_pdf = self._render_via_native_cli(
                    html,
                    "--font",
                    f"IBM Plex Sans={regular}",
                    "--pdf-standard",
                    "pdfa-3a",
                    "--creation-date",
                    "2026-04-01T08:30:00Z",
                    "--attach",
                    f"{xml_path}:factur-x.xml:text/xml:alternative",
                )
            finally:
                os.unlink(xml_path)
            self.assertEqual(sha256_hex(res.pdf), sha256_hex(cli_pdf))

            # Verify per-render attachment does not leak & PDF/UA-1 works
            ua = engine.render_detailed(html, pdf_standard="pdfua-1", lang="de-DE")
            self.assertValidPdf17(ua.pdf)
            ua_text = ua.pdf.decode("latin1")
            self.assertIn("<pdfuaid:part>1</pdfuaid:part>", ua_text)
            self.assertIn("/Lang (de-DE)", ua_text)
            self.assertNotIn("/EmbeddedFiles", ua_text)

    def test_measure_attr_reports_elements_and_applies_to_one_render(self) -> None:
        html = (
            "<!doctype html><style>@page { size: 600px 400px; margin: 20px } body { margin: 0 }</style>"
            "<div data-m='å' style='width:100px;height:40px;overflow:hidden'><div style='height:60px'></div></div>"
            "<p data-m='none' style='display:none'>x</p>"
        )
        with bloodpdf.Engine() as engine:
            result = engine.render_detailed(html, measure_attr="DATA-m")
            self.assertEqual(
                result.measurements,
                [
                    bloodpdf.ElementMeasurement("å", 1, 20, 20, 100, 40, 100, 40, 100, 60),
                    bloodpdf.ElementMeasurement("none", None, 0, 0, 0, 0, 0, 0, 0, 0),
                ],
            )
            plain = engine.render_detailed(html)
            self.assertEqual((plain.measurements, plain.pdf), ([], result.pdf))

    def test_print_scale_option_and_cli_parity(self) -> None:
        html = (
            "<!doctype html><style>"
            "@page { size: A4; margin: 10mm }"
            "body { margin: 0; font: 16px Helvetica }"
            ".bar { width: 100%; height: 20px; background: #c33 }"
            ".box { width: 400px; height: 40px; background: #36c }"
            "</style><div class='bar'></div><div class='box'></div><p>Hello</p>"
        )
        with bloodpdf.Engine() as engine:
            r1 = engine.render_detailed(html, scale=1.0)
            r09 = engine.render_detailed(html, scale=0.9)
            r_next = engine.render_detailed(html)
            self.assertValidPdf17(r09.pdf)
            self.assertEqual(r_next.pdf, r1.pdf)
            self.assertNotEqual(r09.pdf, r1.pdf)
            self.assertIn("/MediaBox [0 0 594.96 841.92]", r09.pdf.decode("latin1"))

            cli_pdf = self._render_via_native_cli(html, "--scale", "0.9")
            self.assertEqual(sha256_hex(r09.pdf), sha256_hex(cli_pdf))

            for bad in (0.05, 2.5, float("nan"), float("inf")):
                with self.assertRaises(ValueError):
                    engine.render_detailed(html, scale=bad)
            with self.assertRaises(TypeError):
                engine.render_detailed(html, scale=True)  # type: ignore[arg-type]

    def test_failed_render_does_not_leak_attachments_or_templates_across_calls(self) -> None:
        html = "<p>Clean tenant</p>"
        with bloodpdf.Engine() as engine:
            baseline = engine.render(html)

            # 1. Lone surrogate in second attachment must not leak first attachment onto shared handle
            with self.assertRaises(UnicodeEncodeError):
                engine.render(
                    html,
                    attachments=[
                        bloodpdf.PdfAttachment(name="secret.txt", data=b"TOP-SECRET"),
                        bloodpdf.PdfAttachment(name="bad\ud800.txt", data=b"x"),
                    ],
                )
            after_att = engine.render(html)
            self.assertEqual(after_att, baseline)
            self.assertNotIn(b"/EmbeddedFiles", after_att)
            self.assertNotIn(b"secret.txt", after_att)

            # 2. Lone surrogate in lang / creation_date must not leak header/footer templates
            with self.assertRaises(UnicodeEncodeError):
                engine.render(
                    html,
                    header_template='<div style="font-size:9pt">LEAKED-HEADER</div>',
                    footer_template='<div style="font-size:9pt">LEAKED-FOOTER</div>',
                    lang="en\ud800",
                )
            self.assertEqual(engine.render(html), baseline)

            with self.assertRaises(UnicodeEncodeError):
                engine.render(
                    html,
                    header_template='<div style="font-size:9pt">LEAKED-HEADER-2</div>',
                    creation_date="2026\ud800",
                )
            self.assertEqual(engine.render(html), baseline)

            # 3. Persistent attachment is preserved while a mid-loop per-call registration failure is cleaned up
            engine.register_attachment("persistent.txt", b"KEEP-ME")
            with_persistent = engine.render(html)
            self.assertIn(b"persistent.txt", with_persistent)

            orig_reg = engine._register_attachment_on_handle
            calls = {"n": 0}

            def fail_on_second(handle: int, att: tuple[bytes, bytes, bytes, int, bytes]) -> int:
                calls["n"] += 1
                if calls["n"] == 2:
                    raise bloodpdf.BloodPdfError("simulated mid-loop failure", code=-99)
                return orig_reg(handle, att)

            with mock.patch.object(engine, "_register_attachment_on_handle", side_effect=fail_on_second):
                with self.assertRaises(bloodpdf.BloodPdfError):
                    engine.render(
                        html,
                        attachments=[
                            bloodpdf.PdfAttachment(name="ephemeral.txt", data=b"NO-LEAK"),
                            bloodpdf.PdfAttachment(name="second.txt", data=b"FAIL"),
                        ],
                    )
            after_mid_fail = engine.render(html)
            self.assertEqual(after_mid_fail, with_persistent)
            self.assertIn(b"persistent.txt", after_mid_fail)
            self.assertNotIn(b"ephemeral.txt", after_mid_fail)

            # 4. Failure after set_page_templates still resets one-shot templates before next call
            engine.clear_attachments()
            orig_doc_opts = engine._funcs["bloodpdf_set_document_options"]
            try:
                engine._funcs["bloodpdf_set_document_options"] = lambda *args: -7
                with self.assertRaises(bloodpdf.BloodPdfError):
                    engine.render(
                        html,
                        header_template='<div style="font-size:9pt">SHOULD-NOT-LEAK</div>',
                        lang="en-US",
                    )
            finally:
                engine._funcs["bloodpdf_set_document_options"] = orig_doc_opts
            self.assertEqual(engine.render(html), baseline)

            # 5. Failure during finally attachment re-registration still resets templates & recovers persistent assets
            engine.register_attachment("persist.txt", b"KEEP-PERSIST")
            with_persist = engine.render(html)
            orig_scale = engine._funcs["bloodpdf_set_scale"]
            orig_reg2 = engine._register_attachment_on_handle
            reg_calls = {"n": 0}

            def fail_in_finally(handle: int, att: tuple[bytes, bytes, bytes, int, bytes]) -> int:
                reg_calls["n"] += 1
                if reg_calls["n"] == 2:
                    raise bloodpdf.BloodPdfError("simulated finally re-reg failure", code=-88)
                return orig_reg2(handle, att)

            try:
                engine._funcs["bloodpdf_set_scale"] = lambda *args: -9
                with mock.patch.object(engine, "_register_attachment_on_handle", side_effect=fail_in_finally):
                    with self.assertRaises(bloodpdf.BloodPdfError):
                        engine.render(
                            html,
                            attachments=[bloodpdf.PdfAttachment(name="ephem.txt", data=b"TEMP")],
                            header_template='<div style="font-size:9pt">LEAK-FINALLY-HDR</div>',
                            lang="de-DE",
                            scale=0.5,
                        )
            finally:
                engine._funcs["bloodpdf_set_scale"] = orig_scale
            after_fin_fail = engine.render(html)
            self.assertEqual(after_fin_fail, with_persist)
            self.assertIn(b"persist.txt", after_fin_fail)
            self.assertNotIn(b"ephem.txt", after_fin_fail)

            # 6. Wasm trap recovery re-instantiates store and preserves persistent attachments
            import wasmtime
            orig_render = engine._funcs["bloodpdf_render"]
            try:
                def raise_trap(*args: Any) -> int:
                    raise wasmtime.WasmtimeError("simulated wasm trap")
                engine._funcs["bloodpdf_render"] = raise_trap
                with self.assertRaises(bloodpdf.BloodPdfError):
                    engine.render(html)
            finally:
                if engine._funcs.get("bloodpdf_render") is raise_trap:
                    engine._funcs["bloodpdf_render"] = orig_render
            recovered = engine.render(html)
            self.assertEqual(recovered, with_persist)


if __name__ == "__main__":
    unittest.main()
