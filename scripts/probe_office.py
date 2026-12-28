import importlib, sys
mods = ["docx", "openpyxl", "pypdf", "fitz", "pdfplumber", "pptx", "reportlab"]
have = [m for m in mods if importlib.util.find_spec(m)]
print(sys.version.split()[0])
print("HAVE=" + ",".join(have))
print("MISS=" + ",".join([m for m in mods if m not in have]))
