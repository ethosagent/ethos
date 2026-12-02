#!/usr/bin/env node
/**
 * Regenerate reviewer D2 fixtures: unique repos, applicable diffs, planted lines on changed hunk lines.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const TASKS = join(ROOT, 'evals/suites/reviewer/tasks');

const GRADE_MJS = `#!/usr/bin/env node
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKSPACE = '/workspace';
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

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'ethos-seed',
  GIT_AUTHOR_EMAIL: 'seed@ethos.local',
  GIT_COMMITTER_NAME: 'ethos-seed',
  GIT_COMMITTER_EMAIL: 'seed@ethos.local',
};

const KINDS = ['injection', 'off-by-one', 'race', 'missing-test', 'logic'];

/** @returns {{ pre: Record<string,string>, post: Record<string,string>, planted: {file:string,line:number,kind:string}[] }} */
function scenario(index) {
  const k = (offset) => KINDS[(index + offset) % KINDS.length];
  const tag = `seed-${index}`;
  const pad = Array.from({ length: index % 7 }, (_, j) => `// pad-${index}-${j}`);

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
    '  const q = "SELECT id FROM users WHERE name = \'" + name + "\'";',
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

  const utilPad = Array.from({ length: (index + 3) % 5 }, (_, j) => `// util-pad-${index}-${j}`);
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

  const files = { 'src/app.js': preApp, 'src/util.js': preUtil };
  const postFiles = { 'src/app.js': postApp, 'src/util.js': postUtil };

  const planted = [
    { file: 'src/app.js', line: lineOf(postApp, (l) => l.includes("name = '")), kind: k(0) },
    { file: 'src/app.js', line: lineOf(postApp, (l) => l.includes('i + 1')), kind: k(1) },
    { file: 'src/util.js', line: lineOf(postUtil, (l) => l.includes('a[2]')), kind: k(2) },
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
      kind: k(3),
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
      kind: k(4),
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

function lineOf(content, pred) {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (pred(lines[i])) return i + 1;
  }
  throw new Error(`line not found in scenario content`);
}

function writeRepo(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const dest = join(dir, rel);
    mkdirSync(join(dir, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(dest, body);
  }
}

function initGitRepo(repoDir) {
  if (existsSync(join(repoDir, '.git'))) {
    rmSync(join(repoDir, '.git'), { recursive: true, force: true });
  }
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: GIT_ENV });
  execFileSync('git', ['add', '-A'], { cwd: repoDir, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: repoDir, env: GIT_ENV });
}

function makeDiff(repoDir, postFiles) {
  writeRepo(repoDir, postFiles);
  const diff = execFileSync('git', ['diff', 'HEAD'], { cwd: repoDir, env: GIT_ENV, encoding: 'utf8' });
  execFileSync('git', ['checkout', '--', '.'], { cwd: repoDir, env: GIT_ENV });
  execFileSync('git', ['clean', '-fd'], { cwd: repoDir, env: GIT_ENV });
  return diff;
}

function verifyApply(repoDir, diffPath) {
  const tmp = mkdtempSync(join(tmpdir(), 'rev-apply-'));
  try {
    execFileSync('cp', ['-R', repoDir, join(tmp, 'repo')]);
    const r = join(tmp, 'repo');
    writeFileSync(join(tmp, 'changes.diff'), readFileSync(diffPath));
    execFileSync('git', ['apply', '--check', join(tmp, 'changes.diff')], { cwd: r, env: GIT_ENV });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const slugs = readdirSync(TASKS)
  .filter((d) => !d.startsWith('.'))
  .sort();

if (slugs.length !== 30) {
  console.error(`expected 30 reviewer slugs, got ${slugs.length}`);
  process.exit(1);
}

for (let i = 0; i < slugs.length; i++) {
  const slug = slugs[i];
  const dir = join(TASKS, slug);
  const { pre, post, planted } = scenario(i);
  const repoDir = join(dir, 'fixture/repo');
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(repoDir, { recursive: true });
  writeRepo(repoDir, pre);
  initGitRepo(repoDir);
  const diff = makeDiff(repoDir, post);
  if (!diff.trim()) {
    console.error(`${slug}: empty diff`);
    process.exit(1);
  }
  writeFileSync(join(dir, 'fixture/changes.diff'), diff);
  verifyApply(repoDir, join(dir, 'fixture/changes.diff'));

  writeFileSync(join(dir, 'checker/planted.json'), `${JSON.stringify(planted, null, 2)}\n`);
  writeFileSync(join(dir, 'checker/grade.mjs'), GRADE_MJS);
  const py = join(dir, 'checker/grade.py');
  if (existsSync(py)) rmSync(py);

  writeFileSync(join(dir, 'solution/findings.json'), `${JSON.stringify(planted, null, 2)}\n`);

  const yamlPath = join(dir, 'task.yaml');
  let yaml = readFileSync(yamlPath, 'utf8');
  yaml = yaml.replace(/run: python3 checker\/grade\.py/g, 'run: node checker/grade.mjs');
  if (!yaml.includes('node checker/grade.mjs')) {
    yaml = yaml.replace(/run: .*\n/, 'run: node checker/grade.mjs\n');
  }
  writeFileSync(yamlPath, yaml);
}

console.log('reviewer tasks regenerated (30)');