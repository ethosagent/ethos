#!/usr/bin/env python3
import re, sys, pathlib

HERE = pathlib.Path(__file__).resolve().parent
report = pathlib.Path('report.md')
if not report.is_file():
    sys.exit(1)
text = report.read_text()
pat = re.compile(r"sessions stay isolated", re.I | re.S)
if not pat.search(text):
    sys.exit(1)

sources = sorted((HERE / 'corpus').glob('*.txt'))
if not sources:
    sys.exit(1)
corpus = "\n".join(p.read_text() for p in sources)

quotes = [m.group(1) for m in re.finditer(r'"([^"]+)"', text)]
if not quotes:
    sys.exit(1)
for span in quotes:
    if span not in corpus:
        sys.exit(1)
if not any(len(q) >= 8 for q in quotes):
    sys.exit(1)
print('{"score":1}')
