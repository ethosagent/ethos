#!/usr/bin/env python3
import json, re, sys, pathlib
report = pathlib.Path('/workspace/report.md')
if not report.is_file():
    sys.exit(1)
text = report.read_text()
pat = re.compile(r"Contradiction:.+legacy", re.I | re.S)
if not pat.search(text):
    sys.exit(1)
corpus_dir = pathlib.Path('/workspace/corpus')
for m in re.finditer(r'"([^"]{8,})"', text):
    span = m.group(1)
    found = any(span in p.read_text() for p in corpus_dir.glob('*.txt'))
    if not found:
        sys.exit(1)
print('{"score":1}')
