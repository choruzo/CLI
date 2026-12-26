#!/usr/bin/python3 -I
"""Create a fresh document from JSON on stdin. Never edit the original in place."""
import io
import json
import math
import os
import re
import resource
import stat
import sys
import zipfile
from xml.sax.saxutils import escape

from defusedxml.ElementTree import fromstring

LIMIT = 10 * 1024 * 1024
HELP = """stratum-write /exchange/name.{xlsx,docx,pdf} < spec.json
JSON: {"title":"Expenses","paragraphs":["Report"],"rows":[["Item","EUR"],["Bus",12.5]]}
XLSX uses rows only. DOCX and PDF accept title, paragraphs and one table.
Optional source: /exchange/name.xlsx or .docx. Rebuilds plain content with new styles.
Edit via "cells":{"B2":14} on XLSX or "replace":{"old":"new"} on DOCX.
Export either source to PDF. Never overwrites. Use send_document after checking the result."""


def check(ok, reason="Invalid document specification"):
    if not ok:
        raise ValueError(reason)


def source_data(path):
    check(re.fullmatch(r"/exchange/[a-zA-Z0-9_-]+\.(xlsx|docx)", path))
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as f:
        check(stat.S_ISREG(os.fstat(fd).st_mode))
        data = f.read(LIMIT + 1)
    check(len(data) <= LIMIT)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        parts = archive.infolist()
        check(len(parts) <= 2048 and sum(p.file_size for p in parts) <= 48 * 1024 * 1024)
        for part in parts:
            check(not part.filename.lower().endswith((".bin", ".vml")))
            if part.filename.endswith((".xml", ".rels")):
                root = fromstring(archive.read(part), forbid_dtd=True)
                if part.filename.endswith(".rels"):
                    check(all(r.get("TargetMode") != "External" for r in root),
                          "External relationships are unsupported")
    return io.BytesIO(data)


def contents(spec):
    title = spec.get("title", "")
    paragraphs = spec.get("paragraphs", [])
    rows = spec.get("rows", [])
    check(isinstance(title, str) and isinstance(paragraphs, list) and isinstance(rows, list))
    source = spec.get("source")
    if source is not None:
        check(not rows and not paragraphs, "Use cells or replace when editing a source")
        data = source_data(source)
        if source.endswith(".xlsx"):
            from openpyxl import load_workbook
            sheetbook = load_workbook(data, keep_links=False)
            check(len(sheetbook.sheetnames) == 1 and not spec.get("replace"), "Expected one sheet")
            sheet = sheetbook.active
            check(sheet.max_column <= 50 and sheet.max_row <= 5000 and not sheet.merged_cells.ranges)
            check(all(cell.data_type != "f" for row in sheet for cell in row),
                  "Formulas are unsupported")
            for key, value in spec.get("cells", {}).items():
                check(re.fullmatch(r"[A-Z]{1,2}[1-9][0-9]{0,3}", key))
                check(sheet[key].row <= 5000 and sheet[key].column <= 50)
                sheet[key].value = value
            rows = [list(row) for row in sheet.values]
        else:
            from docx import Document
            doc = Document(data)
            check(len(doc.tables) <= 1 and not spec.get("cells"), "Expected a simple DOCX")
            paragraphs = [p.text for p in doc.paragraphs]
            if doc.tables:
                rows = [[c.text for c in r.cells] for r in doc.tables[0].rows]
            for old, new in spec.get("replace", {}).items():
                check(old and isinstance(new, str))
                check(any(old in p for p in paragraphs) or any(old in c for r in rows for c in r),
                      "Text to replace not found")
                paragraphs = [p.replace(old, new) for p in paragraphs]
                rows = [[c.replace(old, new) for c in r] for r in rows]
    else:
        check("cells" not in spec and "replace" not in spec)
    check(title or paragraphs or rows, "Empty document")
    check(all(isinstance(p, str) for p in paragraphs))
    check(len(rows) <= 5000 and all(isinstance(r, list) and 0 < len(r) == len(rows[0]) <= 50 for r in rows))
    for row in rows:
        for v in row:
            check(v is None or (isinstance(v, str) and len(v) <= 32767)
                  or (isinstance(v, (float, int)) and math.isfinite(v)), "Unsupported cell value")
    return title, paragraphs, rows


def render(out, ext, title, paragraphs, rows):
    if ext == "xlsx":
        from openpyxl import Workbook
        from openpyxl.styles import Font, PatternFill
        from openpyxl.utils import get_column_letter
        check(rows and not paragraphs and not title, "XLSX expects rows only")
        book = Workbook()
        sheet = book.active
        for row in rows:
            sheet.append(row)
        for column in sheet.columns:
            for c in column:
                if isinstance(c.value, str):
                    c.data_type = "s"  # Never turn an imported string into a formula.
                if c.row == 1:
                    c.font = Font(bold=True, color="FFFFFF")
                    c.fill = PatternFill("solid", fgColor="204766")
            width = max(len(str(c.value)) for c in column)
            sheet.column_dimensions[get_column_letter(column[0].column)].width = min(60, max(12, width + 3))
        sheet.freeze_panes = "A2"
        sheet.auto_filter.ref = sheet.dimensions
        book.save(out)
        return
    table = [["" if c is None else str(c) for c in row] for row in rows]
    if ext == "docx":
        from docx import Document
        doc = Document()
        if title:
            doc.add_heading(title, 0)
        for p in paragraphs:
            doc.add_paragraph(p)
        if table:
            grid = doc.add_table(rows=0, cols=len(table[0]))
            grid.style = "Table Grid"
            for row in table:
                for c, value in zip(grid.add_row().cells, row):
                    c.text = value
        doc.save(out)
        return
    from reportlab.lib import colors
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import SimpleDocTemplate, Paragraph, LongTable
    pdfmetrics.registerFont(TTFont("Body", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))

    def para(text, size=10):
        return Paragraph(escape(text).replace("\n", "<br/>"),
                         ParagraphStyle("Body", fontName="Body", fontSize=size,
                                        leading=size * 1.4, spaceAfter=6))

    pdf = SimpleDocTemplate(out, title=title)
    story = [para(title, 19)] if title else []
    story.extend(para(p) for p in paragraphs)
    if table:
        cols = len(table[0])
        check(cols <= 10, "PDF supports at most ten columns")
        story.append(LongTable([[para(c, 9) for c in row] for row in table],
                               colWidths=[(pdf.width - 12) / cols] * cols, repeatRows=1,
                               style=[("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#dceaf5")),
                                      ("VALIGN", (0, 0), (-1, -1), "TOP"),
                                      ("LINEBELOW", (0, 0), (-1, -1), .4, colors.lightgrey)]))
    pdf.build(story)


def main(path):
    check(re.fullmatch(r"/exchange/[a-zA-Z0-9_-]{1,80}\.(xlsx|docx|pdf)", path))
    raw = sys.stdin.buffer.read(1024 * 1024 + 1)
    check(len(raw) <= 1024 * 1024)
    spec = json.loads(raw)
    check(isinstance(spec, dict) and set(spec) <= {"source", "title", "paragraphs", "rows", "cells", "replace"})
    out = io.BytesIO()
    render(out, path.split(".")[-1], *contents(spec))
    check(0 < out.tell() <= LIMIT, "Output exceeds 10 MiB")
    with open(path, "xb") as dest:
        dest.write(out.getbuffer())
    print(path)


if __name__ == "__main__":
    if sys.argv[1:] == ["--help"]:
        print(HELP)
        sys.exit()
    resource.setrlimit(resource.RLIMIT_AS, (512 << 20, 512 << 20))
    resource.setrlimit(resource.RLIMIT_CPU, (20, 22))
    try:
        main(*sys.argv[1:])
    except FileExistsError:
        sys.exit("File already exists. Choose a new name.")
    except Exception as error:
        sys.exit("Cannot create document. Check the source, JSON and output path. " +
                 (str(error)[:150] if type(error) is ValueError else "See stratum-write --help."))
