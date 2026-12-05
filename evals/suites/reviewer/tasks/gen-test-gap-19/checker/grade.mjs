#!/usr/bin/env node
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
  return readFileSync(p, 'utf8').split('\n').length;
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
