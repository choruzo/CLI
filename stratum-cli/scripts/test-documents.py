"""M26 smoke test. Run inside a fresh box with no mounts and no network."""
from pathlib import Path
import base64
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


class Documents(unittest.TestCase):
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
