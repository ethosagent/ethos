// Pin seed 20261202
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { coachTaskSpecs, generateCoachTasks } from '../eval-generators/coach-tasks';
import { engineerTaskSpecs, generateEngineerBugs } from '../eval-generators/engineer-bugs';
import { DEFAULT_GEN_SEED } from '../eval-generators/lib';
import { generateOperatorTasks, operatorTaskSpecs } from '../eval-generators/operator-tasks';
import {
  generateResearcherCorpus,
  researcherTaskSpecs,
} from '../eval-generators/researcher-corpus';
import {
  buildScenario,
  GRADE_MJS,
  generateReviewerDefects,
  reviewerTaskSpecs,
} from '../eval-generators/reviewer-defects';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SEED = DEFAULT_GEN_SEED;

const GENERATOR_SOURCES = [
  join(ROOT, 'apps/ethos/src/eval-generators/lib.ts'),
  join(ROOT, 'apps/ethos/src/eval-generators/engineer-bugs.ts'),
  join(ROOT, 'apps/ethos/src/eval-generators/researcher-corpus.ts'),
  join(ROOT, 'apps/ethos/src/eval-generators/reviewer-defects.ts'),
  join(ROOT, 'apps/ethos/src/eval-generators/operator-tasks.ts'),
  join(ROOT, 'apps/ethos/src/eval-generators/coach-tasks.ts'),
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

describe('eval-generators', () => {
  it('has no network calls in generator sources', async () => {
    const forbidden = ['fetch(', 'http.request', 'net.connect', 'undici'];
    for (const file of GENERATOR_SOURCES) {
      const src = await readFile(file, 'utf8');
      for (const token of forbidden) {
        expect(src.includes(token), `${file} must not contain ${token}`).toBe(false);
      }
    }
  });

  it('engineer: same seed produces identical bytes in two temp dirs', {
    timeout: 120_000,
  }, async () => {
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

  it('engineer committed gen-* dirs match seed 20261202 output', { timeout: 120_000 }, async () => {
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

  it('researcher: same seed produces identical bytes in two temp dirs', {
    timeout: 120_000,
  }, async () => {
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

  it('researcher committed gen-* dirs match seed 20261202 output', {
    timeout: 120_000,
  }, async () => {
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

  // Reviewer generation shells out to git ~8 times per task (minutes for 172),
  // so bytes are regenerated for a sample: the first eight slugs, whose
  // scenario indices cover all eight auth/store/missing-test variants. The
  // git-free parts (planted.json, solution, grader) are checked for all 172.
  const REVIEWER_SAMPLE = reviewerTaskSpecs()
    .slice(0, 8)
    .map((spec) => spec.slug);

  it('reviewer: the sample covers every scenario variant', () => {
    expect(REVIEWER_SAMPLE.length).toBe(8);
    const variants = new Set(
      reviewerTaskSpecs()
        .filter((spec) => REVIEWER_SAMPLE.includes(spec.slug))
        .map((spec) => spec.scenarioIndex % 8),
    );
    expect(variants.size).toBe(8);
  });

  it('reviewer: same seed produces identical bytes in two temp dirs (sample)', async () => {
    const a = await mkdtemp(join(tmpdir(), 'rev-a-'));
    const b = await mkdtemp(join(tmpdir(), 'rev-b-'));
    try {
      expect(generateReviewerDefects(a, SEED, { only: REVIEWER_SAMPLE })).toBe(8);
      generateReviewerDefects(b, SEED, { only: REVIEWER_SAMPLE });
      expect(mapsEqual(await treeBytes(a), await treeBytes(b))).toBe(true);
      expect(reviewerTaskSpecs().length).toBe(172);
    } finally {
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  }, 120_000);

  it('reviewer committed gen-* dirs match seed 20261202 output (sample)', async () => {
    const committed = join(ROOT, 'evals/suites/reviewer/tasks');
    const tmp = await mkdtemp(join(tmpdir(), 'rev-commit-'));
    try {
      generateReviewerDefects(tmp, SEED, { only: REVIEWER_SAMPLE });
      for (const slug of REVIEWER_SAMPLE) {
        const a = await treeBytes(join(committed, slug));
        const b = await treeBytes(join(tmp, slug));
        expect(mapsEqual(a, b), slug).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  it('reviewer committed gen-* planted, solution and grader match the generator (all)', async () => {
    const committed = join(ROOT, 'evals/suites/reviewer/tasks');
    for (const spec of reviewerTaskSpecs()) {
      const dir = join(committed, spec.slug);
      const planted = `${JSON.stringify(buildScenario(spec.scenarioIndex).planted, null, 2)}\n`;
      expect(await readFile(join(dir, 'checker/planted.json'), 'utf8'), spec.slug).toBe(planted);
      expect(await readFile(join(dir, 'solution/findings.json'), 'utf8'), spec.slug).toBe(planted);
      expect(await readFile(join(dir, 'checker/grade.mjs'), 'utf8'), spec.slug).toBe(GRADE_MJS);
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
