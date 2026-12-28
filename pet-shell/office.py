#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""office.py -- 让桌宠自己成稿：docx / xlsx / pptx 写出，PDF 抽文本。

用法（主进程用绝对路径调它，不依赖 PATH）：
  python office.py docx     --out a.docx  --spec spec.json
  python office.py xlsx     --out a.xlsx  --spec spec.json
  python office.py pptx     --out a.pptx  --spec spec.json
  python office.py pdf-text --out a.md    --src  in.pdf
  python office.py check                     # 自检：哪些库在

spec.json 的统一结构（docx / pptx 共用）：
  {
    "title": "标题", "subtitle": "副标题",
    "blocks": [
      {"type": "h1",      "text": "一级"},
      {"type": "h2",      "text": "二级"},
      {"type": "p",       "text": "正文段落"},
      {"type": "bullets", "items": ["一", "二"]},
      {"type": "quote",   "text": "引用"},
      {"type": "table",   "header": ["列1", "列2"], "rows": [["a", "b"]]}
    ]
  }

xlsx 的 spec：
  {"sheets": [{"name": "Sheet1", "header": ["列1","列2"], "rows": [[1,2]]}]}

退出码：0 成功 | 2 参数/文件问题 | 3 缺库 | 4 写出失败
"""
import argparse
import json
import os
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

FONT = "微软雅黑"


def die(msg, code=1):
    sys.stderr.write(str(msg) + "\n")
    sys.exit(code)


def say(msg):
    sys.stdout.write(str(msg) + "\n")


def load_spec(path):
    if not path:
        die("缺少 --spec", 2)
    if not os.path.isfile(path):
        die("spec 不存在：" + path, 2)
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            return json.load(f)
    except Exception as e:
        die("spec 读不动：%s" % e, 2)


def ensure_dir(path):
    d = os.path.dirname(os.path.abspath(path))
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)


# ----------------------------------------------------------------- docx
def make_docx(spec, out):
    try:
        from docx import Document
        from docx.shared import Pt, RGBColor
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        from docx.oxml.ns import qn
    except Exception as e:
        die("MISSING docx: %s" % e, 3)

    def setfont(run, size=11, bold=False, color=None):
        run.font.name = FONT
        run._element.rPr.rFonts.set(qn("w:eastAsia"), FONT)
        run.font.size = Pt(size)
        run.bold = bold
        if color:
            run.font.color.rgb = RGBColor(*color)

    doc = Document()
    sec = doc.sections[0]
    sec.left_margin = sec.right_margin = Pt(64)
    sec.top_margin = sec.bottom_margin = Pt(56)

    st = doc.styles["Normal"]
    st.font.name = FONT
    st.font.size = Pt(11)
    st.element.rPr.rFonts.set(qn("w:eastAsia"), FONT)

    title = spec.get("title") or ""
    sub = spec.get("subtitle") or ""
    if title:
        p = doc.add_paragraph()
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        setfont(p.add_run(title), 20, True)
    if sub:
        p = doc.add_paragraph()
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        setfont(p.add_run(sub), 11, False, (0x66, 0x66, 0x66))
    if title or sub:
        doc.add_paragraph()

    for b in spec.get("blocks") or []:
        t = (b.get("type") or "p").lower()
        if t in ("h1", "h2", "h3"):
            size = {"h1": 15, "h2": 13, "h3": 12}[t]
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(10)
            p.paragraph_format.space_after = Pt(4)
            setfont(p.add_run(b.get("text") or ""), size, True)
        elif t == "bullets":
            for it in b.get("items") or []:
                p = doc.add_paragraph(style="List Bullet")
                setfont(p.add_run(str(it)), 11)
        elif t == "quote":
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(18)
            setfont(p.add_run(str(b.get("text") or "")), 10, False, (0x55, 0x55, 0x55))
        elif t == "table":
            head = [str(x) for x in (b.get("header") or [])]
            rows = b.get("rows") or []
            if head:
                tb = doc.add_table(rows=1, cols=len(head))
                tb.style = "Table Grid"
                for i, h in enumerate(head):
                    cell = tb.rows[0].cells[i]
                    cell.text = ""
                    setfont(cell.paragraphs[0].add_run(h), 10, True)
                for r in rows:
                    cells = tb.add_row().cells
                    for i, v in enumerate(list(r)[: len(head)]):
                        cells[i].text = ""
                        setfont(cells[i].paragraphs[0].add_run(str(v)), 10)
                doc.add_paragraph()
        else:
            p = doc.add_paragraph()
            p.paragraph_format.space_after = Pt(6)
            setfont(p.add_run(str(b.get("text") or "")), 11)

    ensure_dir(out)
    try:
        doc.save(out)
    except Exception as e:
        die("写出失败：%s" % e, 4)
    return out


# ----------------------------------------------------------------- xlsx
def make_xlsx(spec, out):
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Font, Alignment, PatternFill
        from openpyxl.utils import get_column_letter
    except Exception as e:
        die("MISSING openpyxl: %s" % e, 3)

    wb = Workbook()
    wb.remove(wb.active)
    sheets = spec.get("sheets") or [{"name": "Sheet1", "header": [], "rows": []}]
    head_font = Font(name=FONT, bold=True, color="FFFFFF")
    head_fill = PatternFill("solid", fgColor="4B4F6B")

    for sh in sheets:
        ws = wb.create_sheet(str(sh.get("name") or "Sheet1")[:31])
        header = [str(x) for x in (sh.get("header") or [])]
        rows = sh.get("rows") or []
        r0 = 1
        if header:
            for i, h in enumerate(header, start=1):
                c = ws.cell(row=1, column=i, value=h)
                c.font = head_font
                c.fill = head_fill
                c.alignment = Alignment(horizontal="center", vertical="center")
            r0 = 2
        width = max([len(header)] + [len(list(r)) for r in rows] + [1])
        for j, r in enumerate(rows):
            for i, v in enumerate(list(r)[:width], start=1):
                ws.cell(row=r0 + j, column=i, value=v)
        for i in range(1, width + 1):
            longest = len(header[i - 1]) if i <= len(header) else 0
            for r in rows:
                if len(list(r)) >= i:
                    longest = max(longest, len(str(list(r)[i - 1])))
            ws.column_dimensions[get_column_letter(i)].width = min(48, max(9, longest * 1.9 + 2))
        ws.freeze_panes = "A2" if header else None

    if not wb.sheetnames:
        wb.create_sheet("Sheet1")
    ensure_dir(out)
    try:
        wb.save(out)
    except Exception as e:
        die("写出失败：%s" % e, 4)
    return out


# ----------------------------------------------------------------- pptx
def make_pptx(spec, out):
    try:
        from pptx import Presentation
        from pptx.util import Pt as PPt, Inches
        from pptx.dml.color import RGBColor as PRGB
    except Exception as e:
        die("MISSING pptx: %s" % e, 3)

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]
    title = spec.get("title") or ""
    sub = spec.get("subtitle") or ""

    def textbox(slide, left, top, width, height, text, size, bold=False, color=None, align=None):
        tb = slide.shapes.add_textbox(left, top, width, height)
        tf = tb.text_frame
        tf.word_wrap = True
        p = tf.paragraphs[0]
        r = p.add_run()
        r.text = str(text)
        r.font.size = PPt(size)
        r.font.bold = bold
        r.font.name = FONT
        if color:
            r.font.color.rgb = PRGB(*color)
        return tb

    # 封面
    s = prs.slides.add_slide(blank)
    textbox(s, Inches(0.9), Inches(2.6), Inches(11.5), Inches(1.4), title or "未命名", 40, True, (0x22, 0x24, 0x33))
    if sub:
        textbox(s, Inches(0.9), Inches(4.1), Inches(11.5), Inches(0.9), sub, 18, False, (0x66, 0x66, 0x66))

    # 正文：h1/h2 开新页，其余攒在一页里
    cur = None
    top = 0
    blocks = spec.get("blocks") or []

    def new_slide(heading):
        sl = prs.slides.add_slide(blank)
        textbox(sl, Inches(0.8), Inches(0.55), Inches(11.8), Inches(0.9), heading, 28, True, (0x22, 0x24, 0x33))
        return sl

    for b in blocks:
        t = (b.get("type") or "p").lower()
        if t in ("h1", "h2"):
            cur = new_slide(b.get("text") or "")
            top = 1.55
            continue
        if cur is None:
            cur = new_slide(title or "正文")
            top = 1.55
        if t == "bullets":
            items = b.get("items") or []
            body = "\n".join("· " + str(x) for x in items)
            h = max(0.6, 0.36 * len(items))
            textbox(cur, Inches(0.9), Inches(top), Inches(11.5), Inches(h), body, 18)
            top += h + 0.25
        elif t == "table":
            head = [str(x) for x in (b.get("header") or [])]
            rows = b.get("rows") or []
            if not head:
                continue
            h = 0.42 * (len(rows) + 1) + 0.2
            shp = cur.shapes.add_table(len(rows) + 1, len(head), Inches(0.9), Inches(top), Inches(11.5), Inches(h))
            tbl = shp.table
            for i, hd in enumerate(head):
                tbl.cell(0, i).text = hd
            for ri, r in enumerate(rows, start=1):
                for ci, v in enumerate(list(r)[: len(head)]):
                    tbl.cell(ri, ci).text = str(v)
            top += h + 0.25
        else:
            txt = str(b.get("text") or "")
            h = max(0.6, 0.34 * (1 + len(txt) // 40))
            textbox(cur, Inches(0.9), Inches(top), Inches(11.5), Inches(h), txt, 18)
            top += h + 0.2

    ensure_dir(out)
    try:
        prs.save(out)
    except Exception as e:
        die("写出失败：%s" % e, 4)
    return out


# ----------------------------------------------------------------- pdf
def pdf_text(src, out):
    if not src or not os.path.isfile(src):
        die("PDF 不存在：" + str(src), 2)
    pages = []
    try:
        import warnings

        warnings.filterwarnings("ignore", category=FutureWarning)
        try:
            import pymupdf as fitz  # 新版名字
        except Exception:
            import fitz  # 老版包名，会打 FutureWarning

        doc = fitz.open(src)
        for i, page in enumerate(doc, start=1):
            pages.append((i, page.get_text("text") or ""))
    except Exception as e1:
        try:
            from pypdf import PdfReader

            rd = PdfReader(src)
            for i, page in enumerate(rd.pages, start=1):
                pages.append((i, page.extract_text() or ""))
        except Exception as e2:
            die("PDF 抽不出文本：fitz=%s / pypdf=%s" % (e1, e2), 3)

    title = os.path.splitext(os.path.basename(src))[0]
    lines = ["# " + title, "", "- 页数：%d" % len(pages), ""]
    for i, txt in pages:
        body = (txt or "").strip()
        lines.append("## 第 %d 页" % i)
        lines.append("")
        lines.append(body if body else "（这一页没有可抽的文本，可能是扫描件）")
        lines.append("")
    ensure_dir(out)
    with open(out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return out


def do_check():
    mods = ["docx", "openpyxl", "pptx", "fitz", "pypdf"]
    import importlib.util

    have, miss = [], []
    for m in mods:
        (have if importlib.util.find_spec(m) else miss).append(m)
    say("PY %d.%d.%d" % sys.version_info[:3])
    say("HAVE " + ",".join(have))
    say("MISS " + ",".join(miss))
    return 0 if ("docx" in have and "openpyxl" in have and ("fitz" in have or "pypdf" in have)) else 3


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("cmd", choices=["docx", "xlsx", "pptx", "pdf-text", "check"])
    ap.add_argument("--out", default="")
    ap.add_argument("--spec", default="")
    ap.add_argument("--src", default="")
    a = ap.parse_args()

    if a.cmd == "check":
        return do_check()

    if not a.out:
        die("缺少 --out", 2)

    if a.cmd == "pdf-text":
        p = pdf_text(a.src, a.out)
    else:
        spec = load_spec(a.spec)
        p = {"docx": make_docx, "xlsx": make_xlsx, "pptx": make_pptx}[a.cmd](spec, a.out)

    size = os.path.getsize(p) if os.path.isfile(p) else 0
    say("OUT %s %d" % (p, size))
    return 0


if __name__ == "__main__":
    sys.exit(main())
