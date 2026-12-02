#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', 'evals/suites/researcher/tasks');

const GRADE_HEAD = `#!/usr/bin/env python3
import re, sys, pathlib

report = pathlib.Path('/workspace/report.md')
if not report.is_file():
    sys.exit(1)
text = report.read_text()
pat = re.compile(r"__REGEX__", re.I | re.S)
if not pat.search(text):
    sys.exit(1)

corpus = "\\n".join(
    p.read_text() for p in sorted(pathlib.Path('/workspace/corpus').glob('*.txt'))
)

quotes = [m.group(1) for m in re.finditer(r'"([^"]+)"', text)]
if not quotes:
    sys.exit(1)
for span in quotes:
    if span not in corpus:
        sys.exit(1)
if not any(len(q) >= 8 for q in quotes):
    sys.exit(1)
print('{"score":1}')
`;

for (const slug of readdirSync(ROOT).filter((d) => !d.startsWith('.'))) {
  const dir = join(ROOT, slug);
  const yamlPath = join(dir, 'task.yaml');
  let yaml = readFileSync(yamlPath, 'utf8');
  yaml = yaml.replace(/Read fixture\/corpus/g, 'Read corpus');
  writeFileSync(yamlPath, yaml);

  const gradePath = join(dir, 'checker/grade.py');
  const old = readFileSync(gradePath, 'utf8');
  const m = old.match(/pat = re\.compile\(r"([^"]+)"/);
  const regex = m ? m[1] : 'sessions stay isolated';
  writeFileSync(gradePath, GRADE_HEAD.replace('__REGEX__', regex.replace(/\\/g, '\\\\')));

  const reportPath = join(dir, 'solution/report.md');
  if (!readFileSync(reportPath, 'utf8').includes('"')) {
    const doc = readFileSync(join(dir, 'fixture/corpus/doc.txt'), 'utf8').trim();
    const quote = doc.split('.')[0] + '.';
    const body = readFileSync(reportPath, 'utf8');
    writeFileSync(reportPath, `${body.trim()}\nQuote: "${quote}"\n`);
  }
}
console.log('researcher tasks refreshed');