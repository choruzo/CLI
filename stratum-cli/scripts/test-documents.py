"""M26 smoke test. Run inside a fresh box with no mounts and no network."""
from pathlib import Path
import base64
import json
import subprocess
import sys
import unittest
import zipfile


def read(name, *args, ok=True):
    p = subprocess.run(
        ["stratum-read", "/exchange/" + name, *args],
        capture_output=True, timeout=16, text=True,
    )
    if (p.returncode == 0) != ok:
        raise AssertionError((p.returncode, p.stdout[:120], p.stderr[:120]))
    return p.stdout


def office(name, entries):
    with zipfile.ZipFile("/exchange/" + name, "w", zipfile.ZIP_DEFLATED) as z:
        for path, text in entries.items():
            z.writestr(path, text)


def pdf(label):
    body = b"BT /F1 14 Tf 40 100 Td (%s) Tj ET" % label.encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(body), body),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    data = b"%PDF-1.4\n"
    table = b"xref\n0 6\n0000000000 65535 f \n"
    for i, obj in enumerate(objects, 1):
        table += b"%010d 00000 n \n" % len(data)
        data += b"%d 0 obj\n%s\nendobj\n" % (i, obj)
    Path("/exchange/test.pdf").write_bytes(
        data + table + b"trailer << /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF" % len(data)
    )


def write(name, spec, ok=True):
    path = "/exchange/" + name
    p = subprocess.run(["stratum-write", path], input=json.dumps(spec),
                       capture_output=True, timeout=25, text=True)
    if (p.returncode == 0) != ok:
        raise AssertionError((p.returncode, p.stdout[:120], p.stderr[:180]))
    if ok and p.stdout.strip() != path:
        raise AssertionError(p.stdout)


class Documents(unittest.TestCase):
    def test_compare_versions(self):
        for suffix, amount in [("before", 914.75), ("after", 926.25)]:
            write(suffix + ".xlsx", {"rows": [["Item", "EUR"], ["Taxi", amount]]})
            write(suffix + ".pdf", {"source": "/exchange/" + suffix + ".xlsx"})
        sheet = read("before.xlsx", "--compare", "/exchange/after.xlsx")
        self.assertIn("-xl/worksheets/sheet1.xml B2=914.75", sheet)
        self.assertIn("+xl/worksheets/sheet1.xml B2=926.25", sheet)
        pages = read("before.pdf", "--compare", "/exchange/after.pdf")
        self.assertRegex(pages, r"-Page 1: .*914\.75")
        self.assertRegex(pages, r"\+Page 1: .*926\.25")
        read("before.xlsx", "--compare", "/exchange/before.xlsx", ok=False)
        read("before.xlsx", "--compare", "/etc/passwd", ok=False)

    def test_expenses_export(self):
        write("invoice.docx", {"title": "Factura 017", "paragraphs": ["Taxi 25.75 EUR"]})
        invoice = read("invoice.docx")
        self.assertIn("Taxi 25.75 EUR", invoice)
        amount = float(invoice.split("Taxi ")[1].split()[0])
        write("expenses.xlsx", {"rows": [["Concepto", "EUR"], ["Taxi", amount]]})
        self.assertIn("A2=Taxi\tB2=25.75", read("expenses.xlsx"))
        write("report.pdf", {"source": "/exchange/expenses.xlsx", "title": "Resumen de gastos"})
        report = read("report.pdf")
        for value in ("Resumen de gastos", "Taxi", "25.75"):
            self.assertIn(value, report)
        write("revised.xlsx", {"source": "/exchange/expenses.xlsx", "cells": {"B2": 18.5}})
        self.assertIn("B2=18.5", read("revised.xlsx"))
        self.assertIn("B2=25.75", read("expenses.xlsx"))
        write("revised.docx", {"source": "/exchange/invoice.docx", "replace": {"Taxi": "Tren"}})
        self.assertIn("Tren 25.75", read("revised.docx"))
        self.assertIn("Taxi 25.75", read("invoice.docx"))
        write("invoice.docx", {"title": "Overwrite"}, ok=False)
        self.assertEqual(invoice, read("invoice.docx"))

    def test_writer_boundaries(self):
        write("../escape.pdf", {"title": "bad"}, ok=False)
        write("bad.exe", {"title": "bad"}, ok=False)
        write("empty.pdf", {}, ok=False)
        write("unsafe.pdf", {"source": "/etc/passwd"}, ok=False)
        write("literal.xlsx", {"rows": [["Value"], ["=1+1"]]})
        with zipfile.ZipFile("/exchange/literal.xlsx") as z:
            self.assertNotIn(b"<f>", z.read("xl/worksheets/sheet1.xml"))
        self.assertIn("A2==1+1", read("literal.xlsx"))
        write("escape.pdf", {"paragraphs": ["Importe < 5 & > 1"]})
        self.assertIn("Importe < 5 & > 1", read("escape.pdf"))
        from openpyxl import Workbook
        wb = Workbook()
        wb.active["A1"] = "=1+1"
        wb.save("/exchange/formulas.xlsx")
        write("skip.xlsx", {"source": "/exchange/formulas.xlsx"}, ok=False)
        self.assertFalse(Path("/exchange/skip.xlsx").exists())

    def test_scan(self):
        from PIL import Image, ImageDraw, ImageFont
        from reportlab.pdfgen.canvas import Canvas
        from reportlab.lib.utils import ImageReader
        img = Image.new("RGB", (1100, 620), "white")
        draw = ImageDraw.Draw(img)
        font = ImageFont.truetype("DejaVuSans.ttf", 50)
        for y, row in enumerate([("Item", "EUR"), ("Taxi", "914.75"), ("Hotel", "326.10")]):
            for x, word in zip((60, 700), row):
                draw.text((x, 50 + 120*y), word, fill="black", font=font)
        for ext in ("png", "jpg"):
            img.save("/exchange/scan." + ext)
            self.assertIn("914.75", read("scan." + ext))
        c = Canvas("/exchange/scan.pdf", pagesize=img.size)
        c.drawString(55, 550, "Cover")
        c.showPage()
        c.drawImage(ImageReader(img), 0, 0)
        c.save()
        self.assertNotIn("914.75", read("scan.pdf"))
        mixed = read("scan.pdf")
        self.assertIn("Cover", mixed)
        self.assertIn("Use inspect_document on page 2", mixed)
        pdf("Cover")
        diff = read("test.pdf", "--compare", "/exchange/scan.pdf")
        self.assertIn("#2 page 2: no text layer", diff)
        page = json.loads(read("scan.pdf", "--vision", "2"))
        self.assertTrue(base64.b64decode(page["png"]).startswith(b"\x89PNG"))
        self.assertIn("Page 2/2", page["text"])
        self.assertRegex(page["text"], r"Taxi.*914\.75")
        self.assertRegex(page["text"], r"Hotel.*326\.10")
        self.assertNotIn("png", json.loads(read("scan.pdf", "--inspect", "1")))
        read("scan.pdf", "--page", "0", ok=False)
        read("scan.pdf", "--page", "3", ok=False)
        read("scan.jpg", "--page", "2", ok=False)
        Path("/exchange/fake.png").write_bytes(Path("/exchange/scan.jpg").read_bytes())
        read("fake.png", "--page", "1", ok=False)
        Image.new("RGB", (400, 400), "white").save("/exchange/blank.png")
        self.assertIn("No readable OCR text", read("blank.png", "--page", "1"))

    def test_pdf(self):
        pdf("Hello PDF")
        self.assertIn("Hello PDF", read("test.pdf"))

    def test_word_and_offset(self):
        office("test.docx", {"word/document.xml": '<w:p xmlns:w="w"><w:t>' +
               "á" * 16000 + "final</w:t></w:p>"})
        first = read("test.docx")
        self.assertIn("Untrusted document", first)
        self.assertIn("16000", first)
        self.assertNotIn("final", first)
        self.assertIn("final", read("test.docx", "16000"))

    def test_sheets(self):
        office("test.xlsx", {
            "xl/sharedStrings.xml": "<sst><si><t>Producto</t></si></sst>",
            "xl/worksheets/sheet1.xml": '<sheet><row><c r="A1" t="s"><v>0</v></c>'
                '<c r="C1"><f>99+1</f><v>100</v></c></row></sheet>',
        })
        self.assertIn("A1=Producto\tC1=100", read("test.xlsx"))

    def test_slides(self):
        office("test.pptx", {"ppt/slides/slide10.xml": "<p>last</p>",
                             "ppt/slides/slide2.xml": "<p>first</p>"})
        text = read("test.pptx")
        self.assertLess(text.index("first"), text.index("last"))

    def test_opendocument(self):
        for ext in ("odt", "ods", "odp"):
            office("test." + ext, {"content.xml": "<doc><p>línea</p></doc>"})
            self.assertIn("línea", read("test." + ext))

    def test_invalid(self):
        read("../etc/passwd", ok=False)
        Path("/exchange/link.pdf").symlink_to("/etc/passwd")
        read("link.pdf", ok=False)
        office("bad.docx", {"word/document.xml": '<!DOCTYPE p [<!ENTITY x "x">]><p>&x;</p>'})
        read("bad.docx", ok=False)
        office("large.docx", {"word/document.xml": "a" * (49 * 1024 * 1024)})
        read("large.docx", ok=False)


if sys.argv[1:2] == ["--fixtures"]:
    # El E2E recibe los dos archivos sin montar carpetas del host.
    office("test.docx", {"word/document.xml":
           '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
           '<w:body><w:p><w:r><w:t>M26-' + sys.argv[2] +
           '</w:t></w:r></w:p></w:body></w:document>'})
    pdf("M26-" + sys.argv[3])
    for ext in ("docx", "pdf"):
        print(base64.b64encode(Path("/exchange/test." + ext).read_bytes()).decode())
else:
    unittest.main(verbosity=2)
