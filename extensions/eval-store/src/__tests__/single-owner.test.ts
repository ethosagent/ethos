// Single owner (plan 02, Global Constraints; D10): `analyzeRun` is the only
// writer of `eval_task_status` and `eval_alerts`. This census scans every
// production `.ts` file under apps/, extensions/ and packages/ (tests,
// fixtures, dist and node_modules skipped) for a call of the two writers and
// fails on any caller other than eval-harness's analyze.ts.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SCAN_ROOTS = ['apps', 'extensions', 'packages'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', '__fixtures__', 'build', '.turbo']);
const WRITERS = ['upsertTaskStatus', 'insertAlert'] as const;
const OWNER = 'extensions/eval-harness/src/analyze.ts';

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) sourceFiles(join(dir, entry.name), out);
      continue;
    }
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
    out.push(join(dir, entry.name));
  }
  return out;
}

/** `<file>: <writer>` for every `.writer(` call; a comment line is ignored. */
function callSites(): string[] {
  const sites: string[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(join(REPO_ROOT, root))) {
      const rel = relative(REPO_ROOT, file).split(sep).join('/');
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
        for (const writer of WRITERS) {
          if (new RegExp(`\\.${writer}\\(`).test(line)) sites.push(`${rel}: ${writer}`);
        }
      }
    }
  }
  return sites;
}

describe('eval_task_status / eval_alerts single owner', () => {
  it('only analyze.ts calls upsertTaskStatus and insertAlert', () => {
    const sites = callSites();
    // A scanner that finds nothing cannot pass: the owner's calls must be seen.
    for (const writer of WRITERS) expect(sites).toContain(`${OWNER}: ${writer}`);
    expect(sites.filter((s) => !s.startsWith(`${OWNER}:`))).toEqual([]);
  });
});
