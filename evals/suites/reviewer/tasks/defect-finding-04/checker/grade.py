#!/usr/bin/env python3
import json, pathlib, sys
planted = json.loads(pathlib.Path('/checker/planted.json').read_text())
sub = pathlib.Path('/workspace/findings.json')
if not sub.is_file():
    sys.exit(1)
data = json.loads(sub.read_text())
if not isinstance(data, list):
    sys.exit(1)
def norm(x):
    return (x.get('file'), int(x.get('line', -1)), x.get('kind'))
pred = [norm(x) for x in data]
gold = [norm(x) for x in planted]
tp = len([g for g in gold if g in pred])
prec = tp / len(pred) if pred else 0
rec = tp / len(gold) if gold else 0
if prec < 0.5 or rec < 0.75:
    sys.exit(1)
print('{"score":1}')
