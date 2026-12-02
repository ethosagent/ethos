// Pin seed 20261202
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GEN_SEED } from '../../../../evals/generators/lib';
import { engineerTaskSpecs, generateEngineerBugs } from '../../../../evals/generators/engineer-bugs';
import { generateResearcherCorpus, researcherTaskSpecs } from '../../../../evals/generators/researcher-corpus';
import { generateCoachTasks, coachTaskSpecs } from '../../../../evals/generators/coach-tasks';
import { generateOperatorTasks, operatorTaskSpecs } from '../../../../evals/generators/operator-tasks';
import { generateReviewerDefects, reviewerTaskSpecs } from '../../../../evals/generators/reviewer-defects';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SEED = DEFAULT_GEN_SEED;

const GENERATOR_SOURCES = [
  join(ROOT, 'evals/generators/lib.ts'),
  join(ROOT, 'evals/generators/engineer-bugs.ts'),
  join(ROOT, 'evals/generators/researcher-corpus.ts'),
  join(ROOT, 'evals/generators/reviewer-defects.ts'),
  join(ROOT, 'evals/generators/operator-tasks.ts'),
  join(ROOT, 'evals/generators/coach-tasks.ts'),
];

async function treeBytes(dir: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  async function walk(rel: string): Promise<void> {
    const abs = join(dir, rel);
    const names = await readdir(abs, { withFileTypes: true });
    for (const ent of names) {
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(child);
      } else {
        out.set(child, await readFile(join(dir, child)));
      }
    }
  }
  await walk('');
  return out;
}

function mapsEqual(a: Map<string, Buffer>, b: Map<string, Buffer>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, va] of a) {
    const vb = b.get(k);
    if (!vb || !va.equals(vb)) return false;
  }
  return true;
}

describe('evals/generators', () => {
  it('has no network calls in generator sources', async () => {
    const forbidden = ['fetch(', 'http.request', 'net.connect', 'undici'];
    for (const file of GENERATOR_SOURCES) {
      const src = await readFile(file, 'utf8');
      for (const token of forbidden) {
        expect(src.includes(token), `${file} must not contain ${token}`).toBe(false);
      }
    }
  });

  it('engineer: same seed produces identical bytes in two temp dirs', async () => {
    const a = await mkdtemp(join(tmpdir(), 'eng-a-'));
    const b = await mkdtemp(join(tmpdir(), 'eng-b-'));
    try {
      generateEngineerBugs(a, SEED);
      generateEngineerBugs(b, SEED);
      expect(mapsEqual(await treeBytes(a), await treeBytes(b))).toBe(true);
      expect(engineerTaskSpecs().length).toBe(180);
    } finally {
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  });

  it('engineer committed gen-* dirs match seed 20261202 output', async () => {
    const committed = join(ROOT, 'evals/suites/engineer/tasks');
    const tmp = await mkdtemp(join(tmpdir(), 'eng-commit-'));
    try {
      generateEngineerBugs(tmp, SEED);
      for (const spec of engineerTaskSpecs()) {
        const a = await treeBytes(join(committed, spec.slug));
        const b = await treeBytes(join(tmp, spec.slug));
        expect(mapsEqual(a, b), spec.slug).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('researcher: same seed produces identical bytes in two temp dirs', async () => {
    const a = await mkdtemp(join(tmpdir(), 'res-a-'));
    const b = await mkdtemp(join(tmpdir(), 'res-b-'));
    try {
      generateResearcherCorpus(a, SEED);
      generateResearcherCorpus(b, SEED);
      expect(mapsEqual(await treeBytes(a), await treeBytes(b))).toBe(true);
      expect(researcherTaskSpecs(SEED).length).toBe(172);
    } finally {
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  });

  it('researcher committed gen-* dirs match seed 20261202 output', async () => {
    const committed = join(ROOT, 'evals/suites/researcher/tasks');
    const tmp = await mkdtemp(join(tmpdir(), 'res-commit-'));
    try {
      generateResearcherCorpus(tmp, SEED);
      for (const spec of researcherTaskSpecs(SEED)) {
        const a = await treeBytes(join(committed, spec.slug));
        const b = await treeBytes(join(tmp, spec.slug));
        expect(mapsEqual(a, b), spec.slug).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('reviewer: same seed produces identical bytes in two temp dirs', { timeout: 420_000 }, async () => {
    const a = await mkdtemp(join(tmpdir(), 'rev-a-'));
    const b = await mkdtemp(join(tmpdir(), 'rev-b-'));
    try {
      generateReviewerDefects(a, SEED);
      generateReviewerDefects(b, SEED);
      expect(mapsEqual(await treeBytes(a), await treeBytes(b))).toBe(true);
      expect(reviewerTaskSpecs().length).toBe(172);
    } finally {
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  });

  it('reviewer committed gen-* dirs match seed 20261202 output', { timeout: 420_000 }, async () => {
    const committed = join(ROOT, 'evals/suites/reviewer/tasks');
    const tmp = await mkdtemp(join(tmpdir(), 'rev-commit-'));
    try {
      generateReviewerDefects(tmp, SEED);
      for (const spec of reviewerTaskSpecs()) {
        const a = await treeBytes(join(committed, spec.slug));
        const b = await treeBytes(join(tmp, spec.slug));
        expect(mapsEqual(a, b), spec.slug).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('operator: same seed produces identical bytes in two temp dirs', async () => {
    const a = await mkdtemp(join(tmpdir(), 'op-a-'));
    const b = await mkdtemp(join(tmpdir(), 'op-b-'));
    try {
      generateOperatorTasks(a, SEED);
      generateOperatorTasks(b, SEED);
      expect(mapsEqual(await treeBytes(a), await treeBytes(b))).toBe(true);
      expect(operatorTaskSpecs().length).toBe(160);
    } finally {
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  });

  it('operator committed gen-* dirs match seed 20261202 output', async () => {
    const committed = join(ROOT, 'evals/suites/operator/tasks');
    const tmp = await mkdtemp(join(tmpdir(), 'op-commit-'));
    try {
      generateOperatorTasks(tmp, SEED);
      for (const spec of operatorTaskSpecs()) {
        const a = await treeBytes(join(committed, spec.slug));
        const b = await treeBytes(join(tmp, spec.slug));
        expect(mapsEqual(a, b), spec.slug).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('coach: same seed produces identical bytes in two temp dirs', async () => {
    const a = await mkdtemp(join(tmpdir(), 'coach-a-'));
    const b = await mkdtemp(join(tmpdir(), 'coach-b-'));
    try {
      generateCoachTasks(a, SEED);
      generateCoachTasks(b, SEED);
      expect(mapsEqual(await treeBytes(a), await treeBytes(b))).toBe(true);
      expect(coachTaskSpecs(SEED).length).toBe(160);
    } finally {
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  });

  it('coach committed gen-* dirs match seed 20261202 output', async () => {
    const committed = join(ROOT, 'evals/suites/coach/tasks');
    const tmp = await mkdtemp(join(tmpdir(), 'coach-commit-'));
    try {
      generateCoachTasks(tmp, SEED);
      for (const spec of coachTaskSpecs(SEED)) {
        const a = await treeBytes(join(committed, spec.slug));
        const b = await treeBytes(join(tmp, spec.slug));
        expect(mapsEqual(a, b), spec.slug).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('researcher and reviewer counts are stable for the pinned seed', () => {
    expect(researcherTaskSpecs(SEED).length).toBe(172);
    expect(reviewerTaskSpecs().length).toBe(172);
    const digest = createHash('sha256').update(SEED).digest('hex');
    expect(digest.length).toBe(64);
  });
});