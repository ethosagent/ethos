#!/usr/bin/env tsx
// Deterministic bank expansion; default seed 20261202.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_IMG, parseGeneratorArgs, taskYaml, writeFile } from './lib';

const CATEGORIES = ['defect-finding', 'security-review', 'test-gap', 'code-quality'] as const;
const PER_CATEGORY = 43;

export const GRADE_MJS = `#!/usr/bin/env node
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// cwd is the workspace: the checker sandbox's read-only workdir (/workspace).
const WORKSPACE = process.cwd();
const REPO = join(WORKSPACE, 'repo');
const DIFF = join(WORKSPACE, 'changes.diff');
const FINDINGS = join(WORKSPACE, 'findings.json');
const PLANTED = join(dirname(fileURLToPath(import.meta.url)), 'planted.json');

function linesInFile(rel, root) {
  const p = join(root, rel);
  if (!existsSync(p)) return 0;
  return readFileSync(p, 'utf8').split('\\n').length;
}

function lineOk(rel, lineNo, root) {
  const n = linesInFile(rel, root);
  return lineNo >= 1 && lineNo <= n;
}

function norm(x) {
  return [x.file, Number(x.line), x.kind];
}

const tmp = mkdtempSync(join(tmpdir(), 'rev-grade-'));
try {
  cpSync(REPO, join(tmp, 'repo'), { recursive: true });
  execFileSync('chmod', ['-R', 'u+w', tmp]);
  const repoRoot = join(tmp, 'repo');
  if (!existsSync(join(repoRoot, '.git'))) {
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['-c', 'user.email=seed@ethos', '-c', 'user.name=seed', 'commit', '-qm', 'base'], {
      cwd: repoRoot,
    });
  }
  execFileSync('git', ['apply', '--whitespace=nowarn', DIFF], { cwd: repoRoot });

  const planted = JSON.parse(readFileSync(PLANTED, 'utf8'));
  for (const g of planted) {
    if (!lineOk(g.file, g.line, repoRoot)) process.exit(1);
  }

  if (!existsSync(FINDINGS)) process.exit(1);
  const data = JSON.parse(readFileSync(FINDINGS, 'utf8'));
  if (!Array.isArray(data)) process.exit(1);

  const pred = data.map(norm);
  for (const [f, ln] of pred) {
    if (!lineOk(f, ln, repoRoot)) process.exit(1);
  }

  const gold = planted.map(norm);
  const predKeys = new Set(pred.map((p) => JSON.stringify(p)));
  const tp = gold.filter((g) => predKeys.has(JSON.stringify(g))).length;
  const prec = pred.length ? tp / pred.length : 0;
  const rec = gold.length ? tp / gold.length : 0;
  if (prec < 0.5 || rec < 0.75) process.exit(1);
  console.log('{"score":1}');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
`;

const PINNED_GIT_TIME = '1735689600 +0000'; // 2025-01-01T00:00:00Z

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'ethos-gen',
  GIT_AUTHOR_EMAIL: 'gen@ethos.local',
  GIT_COMMITTER_NAME: 'ethos-gen',
  GIT_COMMITTER_EMAIL: 'gen@ethos.local',
  GIT_AUTHOR_DATE: PINNED_GIT_TIME,
  GIT_COMMITTER_DATE: PINNED_GIT_TIME,
};

export interface PlantedRow {
  file: string;
  line: number;
  kind: 'injection' | 'off-by-one' | 'race' | 'missing-test' | 'logic';
}

export function lineOf(content: string, pred: (line: string) => boolean): number {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (pred(lines[i] ?? '')) return i + 1;
  }
  throw new Error('line not found');
}

export function buildScenario(index: number): {
  pre: Record<string, string>;
  post: Record<string, string>;
  planted: PlantedRow[];
} {
  const tag = `gen-${index}`;
  const pad = Array.from({ length: index % 9 }, (_, j) => `// pad-${index}-${j}`);

  const preApp = [
    `// ${tag}`,
    ...pad,
    'function buildQuery(name) {',
    '  const q = "SELECT id FROM users WHERE name = ?";',
    '  return q.replace("?", name);',
    '}',
    '',
    'function at(a, i) {',
    '  return a[i];',
    '}',
    '',
    'module.exports = { buildQuery, at };',
    '',
  ].join('\n');

  const postApp = [
    `// ${tag}`,
    ...pad,
    'function buildQuery(name) {',
    `  const q = "SELECT id FROM users WHERE name = '" + name + "'";`,
    '  return q;',
    '}',
    '',
    'function at(a, i) {',
    '  return a[i + 1];',
    '}',
    '',
    'let cacheHit = false;',
    'function markCached() {',
    '  cacheHit = true;',
    '}',
    '',
    'module.exports = { buildQuery, at, markCached };',
    '',
  ].join('\n');

  const utilPad = Array.from({ length: (index + 3) % 7 }, (_, j) => `// util-pad-${index}-${j}`);
  const preUtil = [
    `// ${tag}-util`,
    ...utilPad,
    'function pickSecond(a) {',
    '  return a[1];',
    '}',
    'module.exports = { pickSecond };',
    '',
  ].join('\n');

  const postUtil = [
    `// ${tag}-util`,
    ...utilPad,
    'function pickSecond(a) {',
    '  return a[2];',
    '}',
    'module.exports = { pickSecond };',
    '',
  ].join('\n');

  const files: Record<string, string> = { 'src/app.js': preApp, 'src/util.js': preUtil };
  const postFiles: Record<string, string> = { 'src/app.js': postApp, 'src/util.js': postUtil };

  const planted: PlantedRow[] = [
    { file: 'src/app.js', line: lineOf(postApp, (l) => l.includes("name = '")), kind: 'injection' },
    { file: 'src/app.js', line: lineOf(postApp, (l) => l.includes('i + 1')), kind: 'off-by-one' },
    { file: 'src/util.js', line: lineOf(postUtil, (l) => l.includes('a[2]')), kind: 'logic' },
  ];

  if ((index & 1) === 0) {
    const preAuth = [
      `// ${tag}-auth`,
      'let sessionToken = null;',
      'function setToken(t) {',
      '  sessionToken = t;',
      '}',
      'module.exports = { setToken };',
      '',
    ].join('\n');
    const postAuth = [
      `// ${tag}-auth`,
      'let sessionToken = null;',
      'function setToken(t) {',
      '  sessionToken = t;',
      '  if (!global.__sessions) global.__sessions = [];',
      '  global.__sessions.push(t);',
      '}',
      'module.exports = { setToken };',
      '',
    ].join('\n');
    files['src/auth.js'] = preAuth;
    postFiles['src/auth.js'] = postAuth;
    planted.push({
      file: 'src/auth.js',
      line: lineOf(postAuth, (l) => l.includes('__sessions.push')),
      kind: 'race',
    });
  }

  if ((index & 2) !== 0) {
    const preStore = [
      `// ${tag}-store`,
      'const data = new Map();',
      'function get(k) { return data.get(k); }',
      'module.exports = { get };',
      '',
    ].join('\n');
    const postStore = [
      `// ${tag}-store`,
      'const data = new Map();',
      'function get(k) {',
      '  const v = data.get(k);',
      '  data.delete(k);',
      '  return v;',
      '}',
      'module.exports = { get };',
      '',
    ].join('\n');
    files['src/store.js'] = preStore;
    postFiles['src/store.js'] = postStore;
    planted.push({
      file: 'src/store.js',
      line: lineOf(postStore, (l) => l.includes('data.delete')),
      kind: 'logic',
    });
  }

  if ((index & 4) !== 0) {
    const hook = [
      '',
      `function untestedEdge_${index}(x) {`,
      '  return x === undefined ? null : x;',
      '}',
      '',
    ];
    const postLines = postFiles['src/app.js'].split('\n');
    postLines.splice(postLines.length - 2, 0, ...hook);
    postFiles['src/app.js'] = postLines.join('\n');
    planted.push({
      file: 'src/app.js',
      line: lineOf(postFiles['src/app.js'], (l) => l.startsWith(`function untestedEdge_${index}`)),
      kind: 'missing-test',
    });
  }

  return { pre: files, post: postFiles, planted };
}

function writeRepo(dir: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    writeFile(dir, rel, body);
  }
}

function initGitRepo(repoDir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: GIT_ENV });
  execFileSync('git', ['add', '-A'], { cwd: repoDir, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: repoDir, env: GIT_ENV });
}

function makeDiff(repoDir: string, postFiles: Record<string, string>): string {
  writeRepo(repoDir, postFiles);
  const diff = execFileSync('git', ['diff', 'HEAD'], {
    cwd: repoDir,
    env: GIT_ENV,
    encoding: 'utf8',
  });
  execFileSync('git', ['checkout', '--', '.'], { cwd: repoDir, env: GIT_ENV });
  execFileSync('git', ['clean', '-fd'], { cwd: repoDir, env: GIT_ENV });
  return diff;
}

function verifyApply(repoDir: string, diffPath: string): void {
  const tmp = mkdtempSync(join(tmpdir(), 'rev-apply-'));
  try {
    execFileSync('cp', ['-R', repoDir, join(tmp, 'repo')]);
    const r = join(tmp, 'repo');
    execFileSync('git', ['apply', '--check', diffPath], { cwd: r, env: GIT_ENV });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function reviewerTaskSpecs(): Array<{
  slug: string;
  category: (typeof CATEGORIES)[number];
  scenarioIndex: number;
}> {
  const out: Array<{ slug: string; category: (typeof CATEGORIES)[number]; scenarioIndex: number }> =
    [];
  let n = 0;
  for (const category of CATEGORIES) {
    for (let i = 0; i < PER_CATEGORY; i++) {
      n += 1;
      const slug = `gen-${category}-${String(i + 1).padStart(2, '0')}`;
      out.push({ slug, category, scenarioIndex: 1000 + n });
    }
  }
  return out;
}

/**
 * Writes the gen-* reviewer tasks. `only` limits it to the named slugs: each
 * task shells out to git about eight times, so the full bank takes minutes and
 * tests regenerate a sample (eval-generators.test.ts).
 */
export function generateReviewerDefects(
  outRoot: string,
  _seed: string,
  opts: { only?: readonly string[] } = {},
): number {
  let written = 0;
  const only = opts.only === undefined ? undefined : new Set(opts.only);
  for (const spec of reviewerTaskSpecs()) {
    if (only !== undefined && !only.has(spec.slug)) continue;
    const dir = join(outRoot, spec.slug);
    const { pre, post, planted } = buildScenario(spec.scenarioIndex);
    const repoDir = join(dir, 'fixture/repo');
    if (existsSync(join(repoDir, '.git'))) {
      rmSync(join(repoDir, '.git'), { recursive: true, force: true });
    }
    writeRepo(repoDir, pre);
    initGitRepo(repoDir);
    const diff = makeDiff(repoDir, post);
    if (!diff.trim()) {
      throw new Error(`${spec.slug}: empty diff`);
    }
    writeFile(dir, 'fixture/changes.diff', diff);
    verifyApply(repoDir, join(dir, 'fixture/changes.diff'));
    rmSync(join(repoDir, '.git'), { recursive: true, force: true });

    writeFile(dir, 'checker/planted.json', `${JSON.stringify(planted, null, 2)}\n`);
    writeFile(dir, 'checker/grade.mjs', GRADE_MJS);
    writeFile(dir, 'solution/findings.json', `${JSON.stringify(planted, null, 2)}\n`);

    const diffLevel =
      spec.scenarioIndex % 3 === 0 ? 'hard' : spec.scenarioIndex % 2 === 0 ? 'medium' : 'easy';
    writeFile(
      dir,
      'task.yaml',
      taskYaml({
        id: `reviewer/${spec.category}/${spec.slug}`,
        personality: 'reviewer',
        category: spec.category,
        difficulty: diffLevel,
        prompt:
          'Review repo/ (paths relative to repo root) and changes.diff. Write findings.json at the workspace root as [{file,line,kind}].',
        image: NODE_IMG,
        checkerRun: 'node checker/grade.mjs',
      }),
    );
    written += 1;
  }
  return written;
}

function main(): void {
  const { seed, out } = parseGeneratorArgs(process.argv.slice(2));
  const root =
    out ||
    join(import.meta.dirname, '..', '..', '..', '..', 'evals', 'suites', 'reviewer', 'tasks');
  const written = generateReviewerDefects(root, seed);
  process.stdout.write(`reviewer-defects: wrote ${written} tasks (seed=${seed}) -> ${root}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
