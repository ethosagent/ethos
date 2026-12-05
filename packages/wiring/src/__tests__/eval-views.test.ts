// plan 02 G1: the read views `ethos eval trend|compare`, `ethos status` and
// the web `evalSuite.*` RPCs share (one computation, so both surfaces show the
// same numbers). Driven over a real `evals.db` in a temp dir.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttemptOutcome } from '@ethosagent/eval-harness';
import { analyzeRun } from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EvalSuiteListing } from '../eval-run';
import {
  evalRunView,
  evalSuiteOverview,
  evalTrend,
  latestScheduledRun,
  openEvalReader,
  previewRunRegression,
  regressionVerdict,
  runAgeMs,
  runIsInvalid,
  suiteTaskCounts,
} from '../eval-views';

const SUITE = 'engineer';
const HOUR = 3_600_000;
const NOW = 1_000 * HOUR;

let root: string;
let store: SQLiteEvalStore;

function tasks(n: number, failing: number): Record<string, AttemptOutcome[]> {
  const out: Record<string, AttemptOutcome[]> = {};
  for (let i = 0; i < n; i++) out[`engineer/a/t${i}`] = [i < failing ? 'fail' : 'pass'];
  return out;
}

function seedRun(opts: {
  runId: string;
  trigger: 'cli' | 'nightly' | 'weekly' | 'monthly' | 'api';
  startedAt: number;
  outcomes: Record<string, AttemptOutcome[]>;
  status?: 'valid' | 'invalid';
  model?: string;
  flakyTasks?: number;
}): void {
  const status = opts.status ?? 'valid';
  const ids = Object.keys(opts.outcomes);
  const planned = Object.values(opts.outcomes).flat().length;
  const pass1 =
    ids.filter((id) => opts.outcomes[id]?.every((o) => o === 'pass')).length / ids.length;
  const model = opts.model ?? 'model-a';
  store.startRun({
    runId: opts.runId,
    trigger: opts.trigger,
    plannedAttempts: planned,
    budgetUsd: 10,
    startedAt: opts.startedAt,
    specJson: '{}',
    fingerprintJson: JSON.stringify({ suites: { [SUITE]: { model, provider: 'anthropic' } } }),
    fingerprintKey: `run-key-${opts.runId}`,
  });
  let n = 0;
  for (const [taskId, outs] of Object.entries(opts.outcomes)) {
    outs.forEach((outcome, i) => {
      n += 1;
      store.recordAttempt({
        attemptId: `${opts.runId}--${n}`,
        runId: opts.runId,
        suiteId: SUITE,
        taskId,
        split: 'train',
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
        createdAt: opts.startedAt,
      });
    });
  }
  const summary = {
    runId: opts.runId,
    status: status === 'valid' ? 'completed' : 'invalid',
    fingerprintKey: `run-key-${opts.runId}`,
    perSuite: [
      {
        suiteId: SUITE,
        split: 'all',
        fingerprintKey: `key-${model}`,
        status,
        tasks: ids.length,
        attempts: planned,
        pass1,
        ci95: [Math.max(0, pass1 - 0.1), Math.min(1, pass1 + 0.1)],
        costMedianUsd: 0,
        costPerPassUsd: null,
        latencyP50Ms: 0,
        latencyP90Ms: 0,
        tokensMedian: 0,
        flakyTasks: opts.flakyTasks ?? 0,
        flakyTaskIds: [],
      },
    ],
    spentUsd: 0.5,
    infraErrorRate: status === 'valid' ? 0 : 0.2,
  };
  store.finishRun(opts.runId, {
    status: status === 'valid' ? 'completed' : 'invalid',
    spentUsd: 0.5,
    graderCostUsd: 0,
    completedAttempts: planned,
    infraErrorRate: summary.infraErrorRate,
    finishedAt: opts.startedAt + 1,
    summaryJson: JSON.stringify(summary),
  });
}

const listing = (suiteId: string): EvalSuiteListing => ({
  suiteId,
  source: 'builtin',
  personality: suiteId,
  version: '1',
  tasks: { train: 8, heldout: 2 },
  personalityInstalled: true,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eval-views-'));
  store = new SQLiteEvalStore(evalsDbPath(root));
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe('openEvalReader', () => {
  it('returns null and creates nothing when evals.db is absent', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'eval-views-empty-'));
    try {
      expect(await openEvalReader(empty, new FsStorage())).toBeNull();
      expect(existsSync(join(empty, 'evals'))).toBe(false);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('opens an existing evals.db', async () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW, outcomes: tasks(4, 1) });
    const reader = await openEvalReader(root, new FsStorage());
    expect(reader?.run('n1')?.runId).toBe('n1');
    reader?.close();
  });
});

describe('evalTrend', () => {
  it('newest first, valid runs only, with the fields changed against the run before', () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - 4 * HOUR, outcomes: tasks(10, 0) });
    seedRun({
      runId: 'bad',
      trigger: 'nightly',
      startedAt: NOW - 3 * HOUR,
      outcomes: tasks(10, 0),
      status: 'invalid',
    });
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW - 2 * HOUR, outcomes: tasks(10, 1) });
    seedRun({
      runId: 'n2',
      trigger: 'nightly',
      startedAt: NOW - HOUR,
      outcomes: tasks(10, 3),
      model: 'model-b',
      flakyTasks: 2,
    });
    const view = evalTrend(store, SUITE, 2);
    expect(view.runs.map((r) => r.runId)).toEqual(['n2', 'n1']);
    expect(view.runs[0]).toMatchObject({
      trigger: 'nightly',
      pass1: 0.7,
      tasks: 10,
      flakyTasks: 2,
      changed: ['model'],
      alert: null,
    });
    // n1's predecessor (w1) lies outside the window and is still compared.
    expect(view.runs[1]?.changed).toEqual([]);
    expect(view.latestAlert).toBeNull();
    expect(view.taskCounts).toEqual({ flaky: 0, saturated: 0, retired: 0 });
  });

  it('carries the alert a run raised and the latest alert', () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW, outcomes: tasks(10, 2) });
    analyzeRun('n1', { store, now: () => NOW });
    const view = evalTrend(store, SUITE, 10);
    expect(view.runs[0]?.alert).toMatchObject({
      runId: 'n1',
      baselineRunId: 'w1',
      severity: 'hard',
      changed: [],
    });
    expect(view.runs[0]?.alert?.delta).toBeCloseTo(-0.2, 12);
    expect(view.latestAlert?.alertId).toBe(view.runs[0]?.alert?.alertId);
  });
});

describe('suiteTaskCounts', () => {
  it('counts flaky, saturated and retired tasks of the suite', () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW, outcomes: tasks(4, 0) });
    for (const [taskId, status] of [
      ['engineer/a/t0', 'flaky'],
      ['engineer/a/t1', 'saturated'],
      ['engineer/a/t2', 'saturated'],
      ['engineer/a/t3', 'retired'],
    ] as const) {
      store.upsertTaskStatus({ taskId, status, reason: 'r', since: 1, updatedAt: 1 });
    }
    expect(suiteTaskCounts(store, SUITE)).toEqual({ flaky: 1, saturated: 2, retired: 1 });
  });
});

describe('latestScheduledRun and evalSuiteOverview', () => {
  it('a newer cli run never becomes the scheduled headline (U18)', () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW - HOUR, outcomes: tasks(10, 2) });
    seedRun({ runId: 'adhoc', trigger: 'cli', startedAt: NOW, outcomes: tasks(10, 0) });
    expect(latestScheduledRun(store, SUITE)).toMatchObject({ runId: 'n1', pass1: 0.8 });
  });

  it('a monthly run is a scheduled run: it is the headline when newest (plan 02b D11)', () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW - 2 * HOUR, outcomes: tasks(10, 2) });
    seedRun({ runId: 'm1', trigger: 'monthly', startedAt: NOW - HOUR, outcomes: tasks(10, 5) });
    expect(latestScheduledRun(store, SUITE)).toMatchObject({
      runId: 'm1',
      trigger: 'monthly',
      pass1: 0.5,
      alert: null,
    });
  });

  it('lists every suite with its scheduled run and age; a suite with no run has null', () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW - HOUR, outcomes: tasks(10, 2) });
    const rows = evalSuiteOverview(store, [listing(SUITE), listing('coach')], NOW);
    expect(rows.map((r) => r.suiteId)).toEqual([SUITE, 'coach']);
    expect(rows[0]?.latest).toMatchObject({ runId: 'n1', ageMs: HOUR, alert: null });
    expect(rows[0]?.taskCounts).toEqual({ flaky: 0, saturated: 0, retired: 0 });
    expect(rows[1]?.latest).toBeNull();
  });

  it('runAgeMs is now − startedAt, never negative (one clamp for status and the overview)', () => {
    expect(runAgeMs(NOW - HOUR, NOW)).toBe(HOUR);
    expect(runAgeMs(NOW + HOUR, NOW)).toBe(0);
  });

  it('with no evals.db every suite is listed without runs', () => {
    const rows = evalSuiteOverview(null, [listing(SUITE)], NOW);
    expect(rows).toEqual([
      { ...listing(SUITE), latest: null, taskCounts: { flaky: 0, saturated: 0, retired: 0 } },
    ]);
  });
});

describe('evalRunView', () => {
  it("is one run's summary, per-suite scores and alerts; null when unknown", () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW, outcomes: tasks(10, 2) });
    analyzeRun('n1', { store, now: () => NOW });
    const view = evalRunView(store, 'n1');
    expect(view).toMatchObject({
      runId: 'n1',
      trigger: 'nightly',
      status: 'completed',
      startedAt: NOW,
      finishedAt: NOW + 1,
      spentUsd: 0.5,
      budgetUsd: 10,
      infraErrorRate: 0,
    });
    expect(view?.perSuite).toHaveLength(1);
    expect(view?.perSuite[0]).toMatchObject({ suiteId: SUITE, pass1: 0.8 });
    expect(view?.alerts.map((a) => a.severity)).toEqual(['hard']);
    expect(evalRunView(store, 'nope')).toBeNull();
  });
});

// U14 for an operator-started run (CLI `suite run`, web `evalSuite.start`): one preview, one verdict text.
describe('previewRunRegression, regressionVerdict and runIsInvalid', () => {
  it('previews against the weekly baseline and writes no alert row', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    seedRun({ runId: 'a1', trigger: 'api', startedAt: NOW, outcomes: tasks(10, 2) });
    const preview = await previewRunRegression(
      async () => openEvalReader(root, new FsStorage()),
      'a1',
    );
    expect(preview).toHaveLength(1);
    expect(preview[0]).toMatchObject({ suiteId: SUITE, baselineRunId: 'w1', severity: 'hard' });
    expect(
      regressionVerdict(
        preview[0] ?? {
          suiteId: SUITE,
          baselineRunId: null,
          paired: null,
          severity: null,
          changed: [],
        },
      ),
    ).toBe('would alert (hard)');
    expect(store.alerts('a1')).toEqual([]);
  });

  it('is [] with no evals.db; the verdict text names a missing baseline and a clean run', async () => {
    expect(await previewRunRegression(async () => null, 'a1')).toEqual([]);
    const base = { suiteId: SUITE, baselineRunId: null, paired: null, severity: null, changed: [] };
    expect(regressionVerdict(base)).toBe('no weekly baseline yet');
    expect(
      regressionVerdict({
        ...base,
        baselineRunId: 'w1',
        paired: { tasks: 10, delta: 0, ci95: [-0.1, 0.1], before: 1, now: 1 },
      }),
    ).toBe('no regression');
  });

  it('runIsInvalid: failed, invalid, or any invalid suite (D20 exit 2)', () => {
    const summary = (status: string, suiteStatus = 'valid') => ({
      status,
      perSuite: [{ status: suiteStatus }],
    });
    expect(runIsInvalid(summary('completed'))).toBe(false);
    expect(runIsInvalid(summary('budget_stopped'))).toBe(false);
    expect(runIsInvalid(summary('failed'))).toBe(true);
    expect(runIsInvalid(summary('invalid'))).toBe(true);
    expect(runIsInvalid(summary('completed', 'invalid'))).toBe(true);
  });
});
