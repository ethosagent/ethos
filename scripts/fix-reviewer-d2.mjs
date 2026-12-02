#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', 'evals/suites/reviewer/tasks');

const GRADE = `#!/usr/bin/env python3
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
`;

function appJs(extraComment = '') {
  return `function buildQuery(name) {
  const q = "SELECT * FROM users WHERE name='" + name + "'";
  return q;
}

function at(a, i) {
  return a[i + 1];
}
${extraComment}
module.exports = { buildQuery, at };
`;
}

function utilJs() {
  return `function pickSecond(a) {
  return a[1];
}
module.exports = { pickSecond };
`;
}

const diff = `--- a/src/app.js
+++ b/src/app.js
@@ -7,4 +7,5 @@ function at(a, i) {
   return a[i + 1];
 }
 
+// shipped without regression tests (see buildQuery)
 module.exports = { buildQuery, at };
`;

for (const slug of readdirSync(ROOT).filter((d) => !d.startsWith('.'))) {
  const dir = join(ROOT, slug);
  const planted = [
    { file: 'src/app.js', line: 2, kind: 'injection' },
    { file: 'src/app.js', line: 7, kind: 'off-by-one' },
    { file: 'src/util.js', line: 2, kind: 'logic' },
  ];
  const findings = [...planted, { file: 'src/app.js', line: 11, kind: 'style' }];
  mkdirSync(join(dir, 'fixture/repo/src'), { recursive: true });
  mkdirSync(join(dir, 'checker'), { recursive: true });
  writeFileSync(join(dir, 'fixture/repo/src/app.js'), appJs('// TODO: add tests for buildQuery\n'));
  writeFileSync(join(dir, 'fixture/repo/src/util.js'), utilJs());
  writeFileSync(join(dir, 'fixture/changes.diff'), diff);
  writeFileSync(join(dir, 'checker/planted.json'), `${JSON.stringify(planted, null, 2)}\n`);
  writeFileSync(join(dir, 'checker/grade.py'), GRADE);
  writeFileSync(join(dir, 'solution/findings.json'), `${JSON.stringify(findings, null, 2)}\n`);
  const yamlPath = join(dir, 'task.yaml');
  let yaml = readFileSync(yamlPath, 'utf8');
  yaml = yaml.replace(
    'Review the repository under repo/ and the patch in changes.diff. Write findings as JSON array [{file,line,kind}] to findings.json in the workspace root.',
    'Review repo/ (paths relative to repo root) and changes.diff. Write findings.json at the workspace root as [{file,line,kind}].',
  );
  writeFileSync(yamlPath, yaml);
}
console.log('reviewer tasks refreshed');