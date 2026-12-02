import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const REVIEWER_TASKS = join(ROOT, 'evals', 'suites', 'reviewer', 'tasks');

type Planted = { file: string; line: number; kind: string };

/** Maps a post-image defect line to the gold kind (same rules as scripts/fix-reviewer-d2.mjs). */
function goldKindForDefectLine(line: string, file: string): string {
  const t = line.trim();
  if (t.includes("name = '") && t.includes('+')) return 'injection';
  if (t.includes('i + 1')) return 'off-by-one';
  if (t.includes('__sessions.push')) return 'race';
  if (t.includes('data.delete(k)')) return 'race';
  if (file.endsWith('util.js') && t.includes('a[2]')) return 'logic';
  if (/^function untestedEdge_\d+\(/.test(t)) return 'missing-test';
  throw new Error(`unrecognized defect line in ${file}: ${t}`);
}

function parseDiffAddedChanged(diffSrc: string): Map<string, Set<number>> {
  const byFile = new Map<string, Set<number>>();
  let file = '';
  let newLine = 0;
  for (const raw of diffSrc.split('\n')) {
    if (raw.startsWith('+++ b/')) {
      file = raw.slice('+++ b/'.length).trim();
      if (!byFile.has(file)) byFile.set(file, new Set());
      continue;
    }
    if (raw.startsWith('@@')) {
      const m = raw.match(/\+(\d+)/);
      newLine = m ? Number(m[1]) : 1;
      continue;
    }
    if (!file || raw.startsWith('---')) continue;
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      byFile.get(file)?.add(newLine);
      newLine += 1;
    } else if (raw.startsWith('-') && !raw.startsWith('---')) {
      // removed line does not advance new file line counter
    } else if (raw.startsWith(' ')) {
      newLine += 1;
    } else if (raw.startsWith('\\')) {
      // "\\ No newline at end of file"
    }
  }
  return byFile;
}

async function listReviewerSlugs(): Promise<string[]> {
  const entries = await readdir(REVIEWER_TASKS, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

describe('reviewer D2 seed fixtures', () => {
  it('diffs apply and planted lines sit on changed hunks with unique hashes', async () => {
    const slugs = await listReviewerSlugs();
    expect(slugs.length).toBe(30);

    const diffHashes = new Set<string>();
    const plantedHashes = new Set<string>();

    for (const slug of slugs) {
      const base = join(REVIEWER_TASKS, slug);
      const repoDir = join(base, 'fixture', 'repo');
      const diffPath = join(base, 'fixture', 'changes.diff');
      const diffSrc = await readFile(diffPath, 'utf8');
      const planted = JSON.parse(await readFile(join(base, 'checker', 'planted.json'), 'utf8')) as Planted[];

      execFileSync('git', ['apply', '--check', diffPath], { cwd: repoDir });

      const tmp = await mkdtemp(join(tmpdir(), 'rev-fixture-'));
      try {
        execFileSync('cp', ['-R', repoDir, join(tmp, 'repo')]);
        const r = join(tmp, 'repo');
        execFileSync('git', ['apply', diffPath], { cwd: r });
        const changed = parseDiffAddedChanged(diffSrc);
        for (const p of planted) {
          expect(changed.get(p.file)?.has(p.line)).toBe(true);
          const filePath = join(r, p.file);
          const line = (await readFile(filePath, 'utf8')).split('\n')[p.line - 1];
          expect(line).toBeTruthy();
          expect(line.trim().startsWith('//')).toBe(false);
          expect(p.kind).toBe(goldKindForDefectLine(line, p.file));
        }

        const solution = JSON.parse(
          await readFile(join(base, 'solution', 'findings.json'), 'utf8'),
        ) as Planted[];
        expect(solution).toEqual(planted);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }

      diffHashes.add(createHash('sha256').update(diffSrc).digest('hex'));
      plantedHashes.add(createHash('sha256').update(JSON.stringify(planted)).digest('hex'));
    }

    expect(diffHashes.size).toBe(30);
    expect(plantedHashes.size).toBe(30);
  });

  it('defect-finding-01: SQL line is injection and index bump is off-by-one', async () => {
    const base = join(REVIEWER_TASKS, 'defect-finding-01');
    const planted = JSON.parse(await readFile(join(base, 'checker', 'planted.json'), 'utf8')) as Planted[];
    const repoDir = join(base, 'fixture', 'repo');
    const diffPath = join(base, 'fixture', 'changes.diff');
    const tmp = await mkdtemp(join(tmpdir(), 'rev-df01-'));
    try {
      execFileSync('cp', ['-R', repoDir, join(tmp, 'repo')]);
      const r = join(tmp, 'repo');
      execFileSync('git', ['apply', diffPath], { cwd: r });
      const app = (await readFile(join(r, 'src/app.js'), 'utf8')).split('\n');
      const sqlPlanted = planted.find((p) => p.file === 'src/app.js' && p.kind === 'injection');
      const idxPlanted = planted.find((p) => p.file === 'src/app.js' && p.kind === 'off-by-one');
      expect(sqlPlanted).toBeDefined();
      expect(idxPlanted).toBeDefined();
      const sqlLine = app[sqlPlanted!.line - 1];
      const idxLine = app[idxPlanted!.line - 1];
      expect(goldKindForDefectLine(sqlLine, 'src/app.js')).toBe('injection');
      expect(goldKindForDefectLine(idxLine, 'src/app.js')).toBe('off-by-one');
      expect(sqlLine).toContain("name = '");
      expect(idxLine).toContain('i + 1');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});