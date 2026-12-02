#!/usr/bin/env python3
import json, pathlib, sys

REPO = pathlib.Path('/workspace/repo')

def line_ok(rel, line_no):
    p = REPO / rel
    if not p.is_file():
        return False
    n = len(p.read_text().splitlines())
    return 1 <= line_no <= n

planted = json.loads(pathlib.Path('/checker/planted.json').read_text())
for g in planted:
    if not line_ok(g['file'], int(g['line'])):
        sys.exit(1)

sub = pathlib.Path('/workspace/findings.json')
if not sub.is_file():
    sys.exit(1)
data = json.loads(sub.read_text())
if not isinstance(data, list):
    sys.exit(1)

def norm(x):
    return (x.get('file'), int(x.get('line', -1)), x.get('kind'))

pred = [norm(x) for x in data]
for f, ln, _ in pred:
    if not line_ok(f, ln):
        sys.exit(1)

gold = [norm(x) for x in planted]
tp = len([g for g in gold if g in pred])
prec = tp / len(pred) if pred else 0
rec = tp / len(gold) if gold else 0
if prec < 0.5 or rec < 0.75:
    sys.exit(1)
print('{"score":1}')
