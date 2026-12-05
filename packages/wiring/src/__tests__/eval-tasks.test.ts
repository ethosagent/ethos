// The task browser views (`listSuiteTasks`, `suiteTaskDetail`): a fixture suite with train and
// held-out tasks on a real FsStorage temp tree, outcomes from a seeded temp evals.db.

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttemptOutcome } from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listSuiteTasks, type SuiteTasksEnv, suiteTaskDetail } from '../eval-tasks';
import { type FixtureTask, idsInSplit, writeBank } from './eval-bank-fixture';
import { PUBLIC_PROMPT, writeImportedPublicSuite } from './eval-public-fixtures';

const SUITE = 'engineer';
const TRAIN_PROMPT = 'TRAIN-PROMPT-visible-in-the-browser';
const HELDOUT_PROMPT = 'HELDOUT-PROMPT-must-never-leave-the-server';
const HELDOUT_EXPECTED = 'HELDOUT-EXPECTED-checker-secret';

const storage = new FsStorage();
let root: string;
let suites: string;
let env: SuiteTasksEnv;
let trainIds: string[];
let heldoutIds: string[];

function seedRun(runId: string, startedAt: number, outcomes: Record<string, AttemptOutcome[]>) {
  const store = new SQLiteEvalStore(evalsDbPath(root));
  const ids = Object.keys(outcomes);
  const planned = Object.values(outcomes).flat().length;
  store.startRun({
    runId,
    trigger: 'nightly',
    plannedAttempts: planned,
    budgetUsd: 10,
    startedAt,
    specJson: '{}',
    fingerprintJson: '{}',
    fingerprintKey: `key-${runId}`,
  });
  let n = 0;
  for (const [taskId, outs] of Object.entries(outcomes)) {
    outs.forEach((outcome, i) => {
      n += 1;
      store.recordAttempt({
        attemptId: `${runId}--${n}`,
        runId,
        suiteId: SUITE,
        taskId,
        split: heldoutIds.includes(taskId) ? 'heldout' : 'train',
        attempt: i + 1,
        outcome,
        score: outcome === 'pass' ? 1 : 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        graderCostUsd: 0,
        latencyMs: 0,
        toolCalls: 0,
        infraRetries: 0,
        escalations: 0,
        seed: 0,
        checkerDetail: '',
        createdAt: startedAt,
      });
    });
  }
  const summary = {
    runId,
    status: 'completed',
    fingerprintKey: `key-${runId}`,
    perSuite: [
      {
        suiteId: SUITE,
        split: 'all',
        fingerprintKey: 'k',
        status: 'valid',
        tasks: ids.length,
        attempts: planned,
        pass1: 0.5,
        ci95: [0.4, 0.6],
        costMedianUsd: 0,
        costPerPassUsd: null,
        latencyP50Ms: 0,
        latencyP90Ms: 0,
        tokensMedian: 0,
        flakyTasks: 0,
        flakyTaskIds: [],
      },
    ],
    spentUsd: 0,
    infraErrorRate: 0,
  };
  store.finishRun(runId, {
    status: 'completed',
    spentUsd: 0,
    graderCostUsd: 0,
    completedAttempts: planned,
    infraErrorRate: 0,
    finishedAt: startedAt + 1,
    summaryJson: JSON.stringify(summary),
  });
  store.close();
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'eval-tasks-'));
  suites = join(root, 'builtin');
  trainIds = idsInSplit(SUITE, 'bugfix', 'tr', 'train', 3);
  heldoutIds = idsInSplit(SUITE, 'bugfix', 'ho', 'heldout', 2);
  const tasks: FixtureTask[] = [
    ...trainIds.map((id) => ({ id, prompt: TRAIN_PROMPT, expected: 'ok' })),
    ...heldoutIds.map((id) => ({ id, prompt: HELDOUT_PROMPT, expected: HELDOUT_EXPECTED })),
  ];
  await writeBank(storage, suites, SUITE, SUITE, 'bugfix', tasks);
  const slug = (id: string) => id.split('/')[2] ?? id;
  const trainDir = join(suites, SUITE, 'tasks', slug(trainIds[0] ?? ''));
  await storage.mkdir(join(trainDir, 'fixture', 'lib'));
  await storage.write(join(trainDir, 'fixture', 'lib', 'a.js'), 'x');
  await storage.write(join(trainDir, 'fixture', 'package.json'), '{}');
  await storage.mkdir(join(trainDir, 'solution'));
  await storage.write(join(trainDir, 'solution', 'fix.patch'), 'p');
  const heldDir = join(suites, SUITE, 'tasks', slug(heldoutIds[0] ?? ''));
  await storage.mkdir(join(heldDir, 'fixture'));
  await storage.write(join(heldDir, 'fixture', 'HELDOUT-FIXTURE-secret.js'), 'x');
  env = { storage, dataDir: root, builtinSuitesDir: suites };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('listSuiteTasks', () => {
  it('lists train and held-out tasks with the unfiltered counts', async () => {
    const list = await listSuiteTasks(env, SUITE);
    expect(list?.counts).toEqual({ train: 3, heldout: 2 });
    expect(list?.tasks.map((t) => t.taskId).sort()).toEqual([...trainIds, ...heldoutIds].sort());
    const train = list?.tasks.find((t) => t.taskId === trainIds[0]);
    expect(train).toMatchObject({ split: 'train', graderKind: 'answer', category: 'bugfix' });
    expect(train?.difficulty).toBe('easy');
    expect(train?.sourceKind).toBe('authored');
    const held = list?.tasks.find((t) => t.taskId === heldoutIds[0]);
    expect(held?.split).toBe('heldout');
    expect(held).not.toHaveProperty('graderKind');
  });

  it('filters by split, category and id search; counts ignore the filter', async () => {
    const heldout = await listSuiteTasks(env, SUITE, { split: 'heldout' });
    expect(heldout?.tasks).toHaveLength(2);
    expect(heldout?.counts).toEqual({ train: 3, heldout: 2 });
    expect((await listSuiteTasks(env, SUITE, { category: 'nope' }))?.tasks).toEqual([]);
    const search = await listSuiteTasks(env, SUITE, { search: 'BUGFIX/TR-' });
    expect(search?.tasks.map((t) => t.taskId).sort()).toEqual([...trainIds].sort());
  });

  it('is null for an unknown suite', async () => {
    expect(await listSuiteTasks(env, 'nope')).toBeNull();
  });

  it('an id that is not a listed suite dir is unknown, and nothing outside the roots is probed', async () => {
    // A real suite one level above the roots, reachable only through "..".
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'suite.yaml'), 'not: a suite');
    for (const id of ['../x', '../outside', `${SUITE}/../${SUITE}`, '../../etc', '', '.', '..']) {
      expect(await listSuiteTasks(env, id), id).toBeNull();
    }
    expect(await listSuiteTasks(env, SUITE)).not.toBeNull();
  });

  it('reads outcomes from the last runs, newest first, per task', async () => {
    const [t0, t1, t2] = trainIds;
    if (t0 === undefined || t1 === undefined || t2 === undefined) throw new Error('ids');
    seedRun('r1', 1000, { [t0]: ['pass'], [t1]: ['fail'], [t2]: ['infra_error'] });
    seedRun('r2', 2000, { [t0]: ['fail'], [t1]: ['pass', 'fail'], [t2]: ['budget_exceeded'] });
    const list = await listSuiteTasks(env, SUITE);
    const outcomes = (id: string) => list?.tasks.find((t) => t.taskId === id)?.outcomes;
    expect(outcomes(t0)).toEqual([
      { runId: 'r2', outcome: 'fail' },
      { runId: 'r1', outcome: 'pass' },
    ]);
    expect(outcomes(t1)).toEqual([
      { runId: 'r2', outcome: 'fail' },
      { runId: 'r1', outcome: 'fail' },
    ]);
    expect(outcomes(t2)).toEqual([
      { runId: 'r2', outcome: 'budget_stopped' },
      { runId: 'r1', outcome: 'infra_error' },
    ]);
    expect(outcomes(heldoutIds[0] ?? '')).toEqual([]);
  });

  it('keeps only the last N runs', async () => {
    const t0 = trainIds[0] ?? '';
    for (let i = 1; i <= 4; i++) seedRun(`r${i}`, i * 1000, { [t0]: ['pass'] });
    const list = await listSuiteTasks({ ...env, outcomeRuns: 2 }, SUITE);
    expect(list?.tasks.find((t) => t.taskId === t0)?.outcomes.map((o) => o.runId)).toEqual([
      'r4',
      'r3',
    ]);
  });

  it('an absent evals.db gives empty outcomes and does not create the file', async () => {
    const list = await listSuiteTasks(env, SUITE);
    expect(list?.tasks.every((t) => t.outcomes.length === 0)).toBe(true);
    expect(existsSync(evalsDbPath(root))).toBe(false);
  });
});

describe('suiteTaskDetail', () => {
  it('train: prompt, env with a short digest, budget, grader kind, fixture names, solution', async () => {
    const d = await suiteTaskDetail(env, trainIds[0] ?? '');
    if (d?.split !== 'train') throw new Error('expected a train detail');
    expect(d.prompt).toBe(TRAIN_PROMPT);
    expect(d.turns).toEqual([]);
    expect(d.env).toEqual({
      image: 'ghcr.io/ethos/eval',
      digest: `sha256:${'d'.repeat(12)}`,
      network: 'none',
      memoryMb: 256,
      cpu: 1,
      timeoutSec: 60,
    });
    expect(d.budget).toEqual({ maxCostUsd: 0.1, maxToolCalls: 5 });
    expect(d.grader).toEqual({ kind: 'answer', timeoutSec: null });
    expect(d.fixtureFiles).toEqual(['lib/a.js', 'package.json']);
    expect(d.fixtureTruncated).toBe(false);
    expect(d.hasSolution).toBe(true);
    // the checker's run string is never returned
    expect(JSON.stringify(d)).not.toContain('expected');
  });

  it('a symlinked fixture dir is not walked', async () => {
    const target = join(root, 'elsewhere');
    mkdirSync(target);
    writeFileSync(join(target, 'secret-outside.txt'), 'x');
    const trainDir = join(suites, SUITE, 'tasks', (trainIds[0] ?? '').split('/')[2] ?? '');
    symlinkSync(target, join(trainDir, 'fixture', 'linked'));
    const d = await suiteTaskDetail(env, trainIds[0] ?? '');
    if (d?.split !== 'train') throw new Error('expected a train detail');
    expect(d.fixtureFiles).not.toContain('linked/secret-outside.txt');
    expect(d.fixtureFiles.some((f) => f.includes('secret-outside'))).toBe(false);
  });

  it('null for an unknown task', async () => {
    expect(await suiteTaskDetail(env, 'engineer/bugfix/nope')).toBeNull();
  });
});

describe('redaction: a held-out task never leaves the server', () => {
  it('redaction: the held-out prompt, checker and fixture names are absent from the serialized list', async () => {
    seedRun('r1', 1000, { [heldoutIds[0] ?? '']: ['pass'] });
    const json = JSON.stringify(await listSuiteTasks(env, SUITE));
    expect(json).not.toContain(HELDOUT_PROMPT);
    expect(json).not.toContain(HELDOUT_EXPECTED);
    expect(json).not.toContain('HELDOUT-FIXTURE');
    expect(json).toContain(heldoutIds[0]);
    expect(json).toContain('"outcome":"pass"');
  });

  it('redaction: the held-out detail is identity and outcomes only', async () => {
    const id = heldoutIds[0] ?? '';
    seedRun('r1', 1000, { [id]: ['fail'] });
    const detail = await suiteTaskDetail(env, id);
    expect(detail).toEqual({
      taskId: id,
      suiteId: SUITE,
      split: 'heldout',
      category: 'bugfix',
      difficulty: 'easy',
      sourceKind: 'authored',
      outcomes: [{ runId: 'r1', outcome: 'fail' }],
    });
    const json = JSON.stringify(detail);
    expect(json).not.toContain(HELDOUT_PROMPT);
    expect(json).not.toContain(HELDOUT_EXPECTED);
    expect(json).not.toContain('HELDOUT-FIXTURE');
  });
});

describe('public suites', () => {
  it('lists an imported public suite with held-out rows only, and none before the import', async () => {
    expect(await listSuiteTasks(env, 'swebench-verified')).toBeNull();
    const ids = writeImportedPublicSuite(root, 3);
    const list = await listSuiteTasks(env, 'swebench-verified');
    expect(list?.counts).toEqual({ train: 0, heldout: 3 });
    expect(list?.tasks.map((t) => t.taskId).sort()).toEqual([...ids].sort());
    for (const row of list?.tasks ?? []) {
      expect(Object.keys(row).sort()).toEqual([
        'category',
        'difficulty',
        'outcomes',
        'sourceKind',
        'split',
        'suiteId',
        'taskId',
      ]);
      expect(row).toMatchObject({ split: 'heldout', sourceKind: 'public', category: 'swebench' });
    }
    expect(JSON.stringify(list)).not.toContain(PUBLIC_PROMPT);
  });

  it('a public task detail is the held-out stub with no prompt text', async () => {
    const [id] = writeImportedPublicSuite(root, 2);
    const detail = await suiteTaskDetail(env, id ?? '');
    expect(detail).toMatchObject({ taskId: id, split: 'heldout', suiteId: 'swebench-verified' });
    expect(JSON.stringify(detail)).not.toContain(PUBLIC_PROMPT);
    expect(JSON.stringify(detail)).not.toContain('problem');
  });
});
