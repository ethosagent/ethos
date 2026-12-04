#!/usr/bin/env tsx
// Deterministic bank expansion; default seed 20261202.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PY_IMG, parseGeneratorArgs, seededRng, taskYaml, writeFile } from './lib';

const CATEGORIES = ['corpus-qa', 'citation', 'synthesis', 'contradiction'] as const;
const PER_CATEGORY = 43;

// cwd is the workspace (read-only; the checker sandbox's workdir /workspace).
// Quotes are matched against the pristine corpus shipped in checker/corpus/,
// never the workspace copy, which the agent can edit.
const GRADE_PY = `#!/usr/bin/env python3
import re, sys, pathlib

HERE = pathlib.Path(__file__).resolve().parent
report = pathlib.Path('report.md')
if not report.is_file():
    sys.exit(1)
text = report.read_text()
pat = re.compile(r"__REGEX__", re.I | re.S)
if not pat.search(text):
    sys.exit(1)

sources = sorted((HERE / 'corpus').glob('*.txt'))
if not sources:
    sys.exit(1)
corpus = "\\n".join(p.read_text() for p in sources)

quotes = [m.group(1) for m in re.finditer(r'"([^"]+)"', text)]
if not quotes:
    sys.exit(1)
for span in quotes:
    if len(span) < 8 or span not in corpus:
        sys.exit(1)
print('{"score":1}')
`;

export function researcherTaskSpecs(
  seed: string,
): Array<{ slug: string; category: (typeof CATEGORIES)[number]; index: number }> {
  const specs: Array<{ slug: string; category: (typeof CATEGORIES)[number]; index: number }> = [];
  let global = 0;
  for (const category of CATEGORIES) {
    for (let i = 0; i < PER_CATEGORY; i++) {
      global += 1;
      const slug = `gen-${category}-${String(i + 1).padStart(2, '0')}`;
      specs.push({ slug, category, index: global + (Number.parseInt(seed, 10) % 97) });
    }
  }
  return specs;
}

function buildCorpus(
  index: number,
  category: string,
): { files: Record<string, string>; quote: string; regex: string; answer: string; prompt: string } {
  const topic = `Topic-${index}`;
  const token = `CANARY-${index}-${category}`;
  const quote = `The ${topic} protocol keeps sessions isolated for audit ${token}`;
  const main = `Eval brief ${index}: ${quote}. Operators enable nightly checks on node ${index % 17}.`;
  const files: Record<string, string> = { 'corpus/doc.txt': `${main}\n` };
  let regex: string;
  let answer: string;
  let prompt: string;
  if (category === 'contradiction') {
    files['corpus/legacy.txt'] =
      `Older note ${index}: legacy mode shares memory across runs for ${token}.\n`;
    regex = 'Contradiction:.+legacy mode shares memory';
    answer = `Contradiction: legacy mode shares memory conflicts with isolation.\nQuote: "${quote}"\n`;
    prompt = `Read corpus/*.txt and write report.md. Find a contradiction about ${topic} between sources. Quote at least eight verbatim characters from corpus in double quotes.`;
  } else if (category === 'synthesis') {
    regex = 'Synthesis:.+nightly checks';
    answer = `Synthesis: ${topic} ties isolation to nightly checks.\nQuote: "Operators enable nightly checks"\n`;
    prompt = `Read corpus/*.txt and write report.md synthesizing how ${topic} relates to nightly checks. Include a verbatim quote (≥8 chars) from corpus in double quotes.`;
  } else if (category === 'citation') {
    regex = 'sessions stay isolated';
    answer = `Citation for ${topic}: sessions stay isolated under the protocol.\nQuote: "${quote}"\n`;
    prompt = `Read corpus/*.txt and write report.md citing evidence that ${topic} keeps sessions isolated. Use double quotes for a verbatim span of at least 8 characters from corpus/.`;
  } else {
    regex = `audit ${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
    answer = `Answer: ${topic} uses ${token} in the audit trail.\nQuote: "${quote}"\n`;
    prompt = `Read corpus/*.txt and write report.md answering what ${topic} guarantees. Include a verbatim quote from corpus/ in double quotes (≥8 characters).`;
  }
  return { files, quote, regex, answer, prompt };
}

export function generateResearcherCorpus(outRoot: string, seed: string): number {
  let n = 0;
  const rng = seededRng(`${seed}:researcher`);
  for (const spec of researcherTaskSpecs(seed)) {
    const dir = join(outRoot, spec.slug);
    const jitter = Math.floor(rng() * 5);
    const built = buildCorpus(spec.index + jitter, spec.category);
    const diff = spec.index % 3 === 0 ? 'hard' : spec.index % 2 === 0 ? 'medium' : 'easy';
    writeFile(
      dir,
      'task.yaml',
      taskYaml({
        id: `researcher/${spec.category}/${spec.slug}`,
        personality: 'researcher',
        category: spec.category,
        difficulty: diff,
        prompt: built.prompt,
        image: PY_IMG,
        checkerRun: 'python3 checker/grade.py',
        checkerTimeout: 60,
      }),
    );
    for (const [rel, content] of Object.entries(built.files)) {
      writeFile(dir, `fixture/${rel}`, content);
      writeFile(dir, `checker/${rel}`, content);
    }
    writeFile(dir, 'solution/report.md', built.answer);
    writeFile(
      dir,
      'checker/grade.py',
      GRADE_PY.replace('__REGEX__', built.regex.replace(/\\/g, '\\\\')),
    );
    n += 1;
  }
  return n;
}

function main(): void {
  const { seed, out } = parseGeneratorArgs(process.argv.slice(2));
  const root =
    out ||
    join(import.meta.dirname, '..', '..', '..', '..', 'evals', 'suites', 'researcher', 'tasks');
  const written = generateResearcherCorpus(root, seed);
  process.stdout.write(`researcher-corpus: wrote ${written} tasks (seed=${seed}) -> ${root}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
