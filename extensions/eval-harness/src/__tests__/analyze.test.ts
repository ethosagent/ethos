// plan 02, F1 — analyzeRun: task status (D10), regression alerts (D11),
// `changed` (D13) and split scores (D9), per suite (R11). Table-driven over
// synthetic attempts in an in-memory store that implements the port.

import { describe, expect, it } from 'vitest';
import {
  type AnalysisAlertRow,
  type AnalysisAttemptRow,
  type AnalysisRunRow,
  type AnalysisStore,
  type AnalysisTaskStatusRow,
  analyzeRun,
  changedFields,
  compareRuns,
  previewRegression,
  regressionSeverity,
} from '../analyze';
import { type EvalFingerprint, fingerprintKey } from '../fingerprint';
import type { EvalSplit } from '../suite/split';
import type { AttemptOutcome } from '../suite-runner';

const SUITE = 'demo';

function fp(overrides: Partial<EvalFingerprint> = {}): EvalFingerprint {
  return {
    ethosVersion: '1.0.0',
    provider: 'anthropic',
    model: 'model-a',
    personalityId: 'engineer',
    personalityHash: 'p1',
    toolsetHash: 't1',
    suiteVersion: '1',
    taskSetHash: 'ts1',
    images: { img: 'sha256:aa' },
    temperature: null,
    seedPolicy: 'policy',
    ...overrides,
  };
}

interface SuiteSpec {
  fp?: EvalFingerprint;
  status?: 'valid' | 'invalid';
  /** taskId → outcomes of its attempts. */
  tasks: Record<string, AttemptOutcome[]>;
  splits?: Record<string, EvalSplit>;
}

interface FakeRun {
  row: AnalysisRunRow;
  order: number;
  verdicts: Map<string, { status: 'valid' | 'invalid'; key: string }>;
  attempts: AnalysisAttemptRow[];
}

class FakeStore implements AnalysisStore {
  readonly runs: FakeRun[] = [];
  readonly statuses = new Map<string, AnalysisTaskStatusRow>();
  readonly statusWrites: AnalysisTaskStatusRow[] = [];
  readonly alertRows: AnalysisAlertRow[] = [];

  addRun(
    runId: string,
    opts: {
      trigger?: AnalysisRunRow['trigger'];
      startedAt: number;
      suites: Record<string, SuiteSpec>;
    },
  ): void {
    const fingerprints: Record<string, EvalFingerprint> = {};
    const verdicts = new Map<string, { status: 'valid' | 'invalid'; key: string }>();
    const attempts: AnalysisAttemptRow[] = [];
    for (const [suiteId, spec] of Object.entries(opts.suites)) {
      const suiteFp = spec.fp ?? fp();
      fingerprints[suiteId] = suiteFp;
      verdicts.set(suiteId, { status: spec.status ?? 'valid', key: fingerprintKey(suiteFp) });
      for (const [taskId, outcomes] of Object.entries(spec.tasks)) {
        for (const outcome of outcomes) {
          attempts.push({ suiteId, taskId, split: spec.splits?.[taskId] ?? 'train', outcome });
        }
      }
    }
    this.runs.push({
      order: this.runs.length,
      verdicts,
      attempts,
      row: {
        runId,
        trigger: opts.trigger ?? 'weekly',
        startedAt: opts.startedAt,
        fingerprintJson: JSON.stringify({ suites: fingerprints }),
        summaryJson: JSON.stringify({
          perSuite: [...verdicts].map(([suiteId, v]) => ({
            suiteId,
            split: 'all',
            status: v.status,
            fingerprintKey: v.key,
          })),
        }),
      },
    });
  }

  run(runId: string): AnalysisRunRow | null {
    return this.runs.find((r) => r.row.runId === runId)?.row ?? null;
  }

  attempts(runId: string): AnalysisAttemptRow[] {
    return this.runs.find((r) => r.row.runId === runId)?.attempts ?? [];
  }

  recentRuns(
    suiteId: string,
    opts: { status: 'valid'; trigger?: AnalysisRunRow['trigger']; limit: number },
  ): AnalysisRunRow[] {
    return this.runs
      .filter((r) => r.verdicts.get(suiteId)?.status === 'valid')
      .filter((r) => opts.trigger === undefined || r.row.trigger === opts.trigger)
      .sort((a, b) => b.row.startedAt - a.row.startedAt || b.order - a.order)
      .slice(0, opts.limit)
      .map((r) => ({ ...r.row, suiteFingerprintKey: r.verdicts.get(suiteId)?.key ?? '' }));
  }

  taskStatus(taskId: string): AnalysisTaskStatusRow | null {
    return this.statuses.get(taskId) ?? null;
  }

  upsertTaskStatus(row: AnalysisTaskStatusRow): void {
    this.statuses.set(row.taskId, row);
    this.statusWrites.push(row);
  }

  insertAlert(row: AnalysisAlertRow): void {
    if (this.alertRows.some((a) => a.alertId === row.alertId)) return;
    this.alertRows.push(row);
  }
}

const deps = (store: FakeStore) => ({ store, now: () => 1_000 });

type Consistency = 'agree' | 'disagree';
const OUTCOMES: Record<Consistency, AttemptOutcome[]> = {
  agree: ['pass', 'pass'],
  disagree: ['pass', 'fail'],
};

/** One weekly run per entry, each analyzed as it lands (as the cron does). */
function weeklySeries(
  store: FakeStore,
  series: Array<{ x: AttemptOutcome[]; model?: string }>,
): void {
  series.forEach((entry, i) => {
    const runId = `w${i + 1}`;
    store.addRun(runId, {
      startedAt: (i + 1) * 10,
      suites: {
        [SUITE]: {
          fp: fp({ model: entry.model ?? 'model-a' }),
          tasks: { 'engineer/a/x': entry.x, 'engineer/a/y': ['pass', 'fail'] },
        },
      },
    });
    analyzeRun(runId, deps(store));
  });
}

describe('analyzeRun — flaky (D10)', () => {
  const cases: Array<{
    name: string;
    series: Array<Consistency | [Consistency, string]>;
    want: string;
  }> = [
    {
      name: 'flaky after 2-of-4 disagreements',
      series: ['agree', 'disagree', 'agree', 'disagree'],
      want: 'flaky',
    },
    {
      name: 'one disagreement in 4 stays active',
      series: ['agree', 'agree', 'agree', 'disagree'],
      want: 'active',
    },
    {
      name: 'a disagreement older than the last 4 runs does not count',
      series: ['disagree', 'agree', 'agree', 'agree', 'disagree'],
      want: 'active',
    },
    {
      name: 'disagreements under different fingerprint keys do not add up',
      series: [
        ['disagree', 'model-a'],
        ['disagree', 'model-b'],
      ],
      want: 'active',
    },
    {
      name: 'stays flaky after 3 consistent runs',
      series: ['disagree', 'disagree', 'agree', 'agree', 'agree'],
      want: 'flaky',
    },
    {
      name: 'stays flaky when a key change leaves fewer than 4 runs to judge',
      series: ['disagree', 'disagree', ['agree', 'model-b'], ['agree', 'model-b']],
      want: 'flaky',
    },
    {
      name: 'restored after 4 consistent runs',
      series: ['disagree', 'disagree', 'agree', 'agree', 'agree', 'agree'],
      want: 'active',
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const store = new FakeStore();
      weeklySeries(
        store,
        c.series.map((s) =>
          typeof s === 'string' ? { x: OUTCOMES[s] } : { x: OUTCOMES[s[0]], model: s[1] },
        ),
      );
      expect(store.taskStatus('engineer/a/x')?.status ?? 'active').toBe(c.want);
    });
  }

  it('records the transition with a reason and since = now', () => {
    const store = new FakeStore();
    weeklySeries(store, [{ x: OUTCOMES.disagree }, { x: OUTCOMES.disagree }]);
    const row = store.statusWrites.find((r) => r.taskId === 'engineer/a/x');
    expect(row).toMatchObject({ status: 'flaky', since: 1_000, updatedAt: 1_000 });
    expect(row?.reason).toMatch(/2 of the last 2/);
  });

  it('a nightly run changes no status', () => {
    const store = new FakeStore();
    for (let i = 1; i <= 4; i++) {
      store.addRun(`n${i}`, {
        trigger: 'nightly',
        startedAt: i,
        suites: { [SUITE]: { tasks: { 'engineer/a/x': OUTCOMES.disagree } } },
      });
      analyzeRun(`n${i}`, deps(store));
    }
    expect(store.statusWrites).toEqual([]);
  });
});

describe('analyzeRun — saturated (D10)', () => {
  const pass = ['pass', 'pass'] satisfies AttemptOutcome[];
  const cases: Array<{
    name: string;
    series: Array<{ x: AttemptOutcome[]; model?: string }>;
    want: string;
  }> = [
    {
      name: 'all-pass in 6 runs under one model is not saturated',
      series: Array.from({ length: 6 }, () => ({ x: pass })),
      want: 'active',
    },
    {
      name: 'all-pass in the last 6 runs across 2 models is saturated',
      series: Array.from({ length: 6 }, (_, i) => ({
        x: pass,
        model: i < 3 ? 'model-a' : 'model-b',
      })),
      want: 'saturated',
    },
    {
      name: '5 runs across 2 models are not enough',
      series: Array.from({ length: 5 }, (_, i) => ({
        x: pass,
        model: i < 3 ? 'model-a' : 'model-b',
      })),
      want: 'active',
    },
    {
      name: 'one failed attempt in the window blocks it',
      series: Array.from({ length: 6 }, (_, i) => ({
        x: i === 2 ? (['pass', 'fail'] satisfies AttemptOutcome[]) : pass,
        model: i < 3 ? 'model-a' : 'model-b',
      })),
      want: 'active',
    },
    {
      name: 'a saturated task returns to active once it fails',
      series: [
        ...Array.from({ length: 6 }, (_, i) => ({ x: pass, model: i < 3 ? 'model-a' : 'model-b' })),
        { x: ['fail', 'fail'] satisfies AttemptOutcome[], model: 'model-b' },
      ],
      want: 'active',
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const store = new FakeStore();
      weeklySeries(store, c.series);
      expect(store.taskStatus('engineer/a/x')?.status ?? 'active').toBe(c.want);
    });
  }
});

function tasks(n: number, failing: number, category = 'a'): Record<string, AttemptOutcome[]> {
  const out: Record<string, AttemptOutcome[]> = {};
  for (let i = 0; i < n; i++) out[`engineer/${category}/t${i}`] = [i < failing ? 'fail' : 'pass'];
  return out;
}

/** A valid weekly baseline then a nightly run, both over `n` tasks; returns the nightly analysis. */
function regression(n: number, failing: number, opts: { current?: EvalFingerprint } = {}) {
  const store = new FakeStore();
  store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(n, 0) } } });
  store.addRun('night', {
    trigger: 'nightly',
    startedAt: 2,
    suites: {
      [SUITE]: { tasks: tasks(n, failing), ...(opts.current ? { fp: opts.current } : {}) },
    },
  });
  const result = analyzeRun('night', deps(store));
  return { store, suite: result.suites[0] };
}

describe('analyzeRun — regression alert (D11)', () => {
  const cases: Array<{ name: string; n: number; failing: number; want: 'soft' | 'hard' | null }> = [
    { name: 'soft: CI upper < 0 and delta −5 points', n: 100, failing: 5, want: 'soft' },
    { name: 'soft at exactly −3 points with CI upper < 0', n: 300, failing: 9, want: 'soft' },
    { name: 'no alert: delta −5 points but CI reaches 0', n: 40, failing: 2, want: null },
    { name: 'no alert: CI upper < 0 but delta only −2 points', n: 400, failing: 8, want: null },
    { name: 'hard at −10 points regardless of CI', n: 10, failing: 1, want: 'hard' },
    { name: 'no alert without a drop', n: 50, failing: 0, want: null },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const { store, suite } = regression(c.n, c.failing);
      expect(suite?.alert?.severity ?? null).toBe(c.want);
      expect(store.alertRows.map((a) => a.severity)).toEqual(c.want === null ? [] : [c.want]);
    });
  }

  it('the CI conditions hold for the soft cases (pure rule)', () => {
    const rows: Array<[number, [number, number], 'soft' | 'hard' | null]> = [
      [-0.03, [-0.06, -0.001], 'soft'],
      [-0.0299, [-0.06, -0.001], null],
      [-0.05, [-0.09, 0], null],
      [-0.1, [-0.3, 0.05], 'hard'],
      [-0.2, [-0.3, -0.1], 'hard'],
      [0.05, [0.01, 0.09], null],
    ];
    for (const [delta, ci95, want] of rows) {
      expect(regressionSeverity({ tasks: 10, delta, ci95 })).toBe(want);
    }
  });

  it('writes one alert row per run and suite, idempotent on re-analysis', () => {
    const { store } = regression(10, 2);
    analyzeRun('night', deps(store));
    expect(store.alertRows).toHaveLength(1);
    expect(store.alertRows[0]).toMatchObject({
      alertId: 'night--demo',
      runId: 'night',
      baselineRunId: 'base',
      suiteId: SUITE,
      severity: 'hard',
      createdAt: 1_000,
    });
    expect(store.alertRows[0]?.delta).toBeCloseTo(-0.2, 12);
    // U7: both pass rates over the paired (shared) task set, for the channel text.
    const shared = JSON.parse(store.alertRows[0]?.changedJson ?? '{}').shared;
    expect(shared.tasks).toBe(10);
    expect(shared.now - shared.before).toBeCloseTo(store.alertRows[0]?.delta ?? Number.NaN, 12);
  });

  it('flaky tasks are excluded from the paired set', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 1) } },
    });
    // t0 is the only task that dropped; it is flaky, so nothing regressed.
    store.statuses.set('engineer/a/t0', {
      taskId: 'engineer/a/t0',
      status: 'flaky',
      reason: 'seeded',
      since: 0,
      updatedAt: 0,
    });
    const suite = analyzeRun('night', deps(store)).suites[0];
    expect(suite?.paired).toMatchObject({ tasks: 9, delta: 0 });
    expect(suite?.alert).toBeNull();
    expect(suite?.flaky).toEqual(['engineer/a/t0']);
    expect(store.alertRows).toEqual([]);
  });

  it('names the categories that moved the most', () => {
    const store = new FakeStore();
    const base = { ...tasks(4, 0, 'a'), ...tasks(4, 0, 'b'), ...tasks(4, 0, 'c') };
    const now = { ...tasks(4, 4, 'a'), ...tasks(4, 1, 'b'), ...tasks(4, 0, 'c') };
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: base } } });
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 2,
      suites: { [SUITE]: { tasks: now } },
    });
    const alert = analyzeRun('night', deps(store)).suites[0]?.alert;
    expect(alert?.categories).toEqual([
      { category: 'a', tasks: 4, delta: -1 },
      { category: 'b', tasks: 4, delta: -0.25 },
    ]);
    const stored = JSON.parse(store.alertRows[0]?.changedJson ?? '{}');
    expect(stored.categories.map((c: { category: string }) => c.category)).toEqual(['a', 'b']);
  });

  it('compares a weekly run against the previous valid weekly run, not itself', () => {
    const store = new FakeStore();
    store.addRun('w1', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('w2', { startedAt: 2, suites: { [SUITE]: { tasks: tasks(10, 5) } } });
    const suite = analyzeRun('w2', deps(store)).suites[0];
    expect(suite?.alert).toMatchObject({ severity: 'hard', baselineRunId: 'w1' });
  });

  for (const trigger of ['cli', 'api'] as const) {
    it(`an ad hoc ${trigger} run writes no alert, even at a ≥ 10-point drop (R17)`, () => {
      const store = new FakeStore();
      store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
      store.addRun('adhoc', {
        trigger,
        startedAt: 2,
        suites: { [SUITE]: { tasks: tasks(10, 5), fp: fp({ model: 'model-b' }) } },
      });
      const suite = analyzeRun('adhoc', deps(store)).suites[0];
      expect(suite?.alert).toBeNull();
      expect(suite?.paired).toBeNull();
      expect(store.alertRows).toEqual([]);
    });
  }

  it('no baseline, no alert', () => {
    const store = new FakeStore();
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 5) } },
    });
    expect(analyzeRun('night', deps(store)).suites[0]?.alert).toBeNull();
    expect(store.alertRows).toEqual([]);
  });
});

describe('analyzeRun — an invalid run (per suite, R11)', () => {
  it('produces no alert and no status change for the invalid suite', () => {
    const store = new FakeStore();
    store.addRun('w1', {
      startedAt: 1,
      suites: { [SUITE]: { tasks: { 'engineer/a/x': OUTCOMES.disagree } } },
    });
    analyzeRun('w1', deps(store));
    store.addRun('base', {
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 0) }, other: { tasks: tasks(10, 0, 'o') } },
    });
    analyzeRun('base', deps(store));
    const writesBefore = store.statusWrites.length;
    // demo is invalid in w3 (its second disagreement would flag x, and it dropped 100%);
    // other is valid in the same run and still gets its alert.
    store.addRun('w3', {
      startedAt: 3,
      suites: {
        [SUITE]: {
          status: 'invalid',
          tasks: { ...tasks(10, 10), 'engineer/a/x': OUTCOMES.disagree },
        },
        other: { tasks: tasks(10, 10, 'o') },
      },
    });
    const result = analyzeRun('w3', deps(store));
    const demo = result.suites.find((s) => s.suiteId === SUITE);
    expect(demo).toMatchObject({ status: 'invalid', alert: null, statusChanges: [], scores: null });
    expect(store.statusWrites.slice(writesBefore)).toEqual([]);
    expect(store.taskStatus('engineer/a/x')).toBeNull();
    expect(store.alertRows.map((a) => a.suiteId)).toEqual(['other']);
  });

  it('a run that is not in the store yields no analysis', () => {
    expect(analyzeRun('missing', deps(new FakeStore()))).toEqual({ runId: 'missing', suites: [] });
  });
});

describe('analyzeRun — changed (D13)', () => {
  const cases: Array<{ name: string; current: EvalFingerprint; want: string[] }> = [
    { name: 'nothing changed', current: fp(), want: [] },
    { name: 'model only', current: fp({ model: 'model-b' }), want: ['model'] },
    {
      name: 'provider, personality hash and an image digest',
      current: fp({ provider: 'openai', personalityHash: 'p2', images: { img: 'sha256:bb' } }),
      want: ['images', 'personalityHash', 'provider'],
    },
    { name: 'an optional field that appears', current: fp({ gitSha: 'abc' }), want: ['gitSha'] },
    { name: 'ethos version', current: fp({ ethosVersion: '1.1.0' }), want: ['ethosVersion'] },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(changedFields(fp(), c.current)).toEqual(c.want);
      const { store, suite } = regression(10, 5, { current: c.current });
      expect(suite?.alert?.changed).toEqual(c.want);
      expect(JSON.parse(store.alertRows[0]?.changedJson ?? '{}').changed).toEqual(c.want);
    });
  }

  it('records from/to values of the changed fields', () => {
    const { store } = regression(10, 5, { current: fp({ model: 'model-b' }) });
    const stored = JSON.parse(store.alertRows[0]?.changedJson ?? '{}');
    expect(stored.from).toEqual({ model: 'model-a' });
    expect(stored.to).toEqual({ model: 'model-b' });
  });
});

describe('analyzeRun — scores (D9)', () => {
  it('scores held-out and train separately, plus a combined score', () => {
    const store = new FakeStore();
    store.addRun('w1', {
      startedAt: 1,
      suites: {
        [SUITE]: {
          tasks: {
            'engineer/a/t0': ['pass', 'pass'],
            'engineer/a/t1': ['fail', 'fail'],
            'engineer/a/t2': ['pass', 'pass'],
            'engineer/a/t3': ['pass', 'infra_error'],
          },
          splits: { 'engineer/a/t2': 'heldout', 'engineer/a/t3': 'heldout' },
        },
      },
    });
    const scores = analyzeRun('w1', deps(store)).suites[0]?.scores;
    expect(scores?.train).toMatchObject({ tasks: 2, pass1: 0.5 });
    expect(scores?.heldout).toMatchObject({ tasks: 2, pass1: 1 });
    expect(scores?.all).toMatchObject({ tasks: 4, pass1: 0.75 });
    expect(scores?.all?.ci95[0]).toBeLessThanOrEqual(0.75);
    expect(scores?.all?.ci95[1]).toBeGreaterThanOrEqual(0.75);
  });

  it('leaves flaky tasks out of the headline and lists them', () => {
    const store = new FakeStore();
    store.statuses.set('engineer/a/t1', {
      taskId: 'engineer/a/t1',
      status: 'flaky',
      reason: 'seeded',
      since: 0,
      updatedAt: 0,
    });
    store.addRun('n1', {
      trigger: 'nightly',
      startedAt: 1,
      suites: { [SUITE]: { tasks: { 'engineer/a/t0': ['pass'], 'engineer/a/t1': ['fail'] } } },
    });
    const suite = analyzeRun('n1', deps(store)).suites[0];
    // Final review M3: no production caller reads `scores`, so the bootstrap runs only on read.
    expect(Object.getOwnPropertyDescriptor(suite, 'scores')?.get).toBeTypeOf('function');
    expect(suite?.scores?.all).toMatchObject({ tasks: 1, pass1: 1 });
    expect(suite?.scores).toBe(suite?.scores);
    expect(suite?.scores?.heldout).toBeNull();
    expect(suite?.flaky).toEqual(['engineer/a/t1']);
  });
});

describe('previewRegression — U14, the read-only D11 comparison', () => {
  it('decides what analyzeRun would for a cli run, and writes nothing', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 2), fp: fp({ model: 'model-b' }) } },
    });
    const [preview] = previewRegression('adhoc', { store });
    expect(preview).toMatchObject({
      suiteId: SUITE,
      baselineRunId: 'base',
      severity: 'hard',
      changed: ['model'],
    });
    expect(preview?.paired?.tasks).toBe(10);
    expect(preview?.paired?.before).toBe(1);
    expect(preview?.paired?.now).toBeCloseTo(0.8, 12);
    expect(store.alertRows).toEqual([]);
    expect(store.statusWrites).toEqual([]);

    // The same attempts as a nightly run: analyzeRun's writer reaches the same verdict.
    store.addRun('night', {
      trigger: 'nightly',
      startedAt: 3,
      suites: { [SUITE]: { tasks: tasks(10, 2) } },
    });
    expect(analyzeRun('night', deps(store)).suites[0]?.alert?.severity).toBe('hard');
  });

  it('no regression when the paired diff stays within the rule', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(50, 0) } } });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(50, 0) } },
    });
    expect(previewRegression('adhoc', { store })[0]).toMatchObject({
      baselineRunId: 'base',
      severity: null,
    });
  });

  it('no weekly baseline: baselineRunId and paired are null', () => {
    const store = new FakeStore();
    store.addRun('n0', {
      trigger: 'nightly',
      startedAt: 1,
      suites: { [SUITE]: { tasks: tasks(10, 0) } },
    });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 5) } },
    });
    expect(previewRegression('adhoc', { store })).toEqual([
      { suiteId: SUITE, baselineRunId: null, paired: null, severity: null, changed: [] },
    ]);
  });

  it('skips an invalid suite and an unknown run', () => {
    const store = new FakeStore();
    store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('adhoc', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(10, 5), status: 'invalid' } },
    });
    expect(previewRegression('adhoc', { store })).toEqual([]);
    expect(previewRegression('missing', { store })).toEqual([]);
  });
});

describe('compareRuns — the paired diff of two runs (ethos eval compare)', () => {
  it('pairs the shared tasks per suite and names the changed fingerprint fields', () => {
    const store = new FakeStore();
    store.addRun('a', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(10, 0) } } });
    store.addRun('b', {
      trigger: 'cli',
      startedAt: 2,
      suites: { [SUITE]: { tasks: tasks(12, 3), fp: fp({ model: 'model-b' }) } },
    });
    const result = compareRuns('a', 'b', { store });
    expect(result).toHaveLength(1);
    expect(result?.[0]).toMatchObject({ suiteId: SUITE, changed: ['model'] });
    expect(result?.[0]?.paired).toMatchObject({ tasks: 10, before: 1 });
    expect(result?.[0]?.paired.delta).toBeCloseTo(-0.3, 12);
    expect(store.alertRows).toEqual([]);
    expect(store.statusWrites).toEqual([]);
  });

  it('only suites both runs scored; null when a run is missing', () => {
    const store = new FakeStore();
    store.addRun('a', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(2, 0) } } });
    store.addRun('b', { startedAt: 2, suites: { other: { tasks: tasks(2, 0) } } });
    expect(compareRuns('a', 'b', { store })).toEqual([]);
    expect(compareRuns('a', 'nope', { store })).toBeNull();
  });
});
