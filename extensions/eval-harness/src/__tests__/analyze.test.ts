// plan 02, F1 — analyzeRun: task status (D10), regression alerts (D11),
// `changed` (D13) and split scores (D9), per suite (R11). Table-driven over
// synthetic attempts in an in-memory store that implements the port.

import { describe, expect, it } from 'vitest';
import { analyzeRun, changedFields } from '../analyze';
import type { EvalFingerprint } from '../fingerprint';
import type { AttemptOutcome } from '../suite-runner';
import {
  type Consistency,
  deps,
  FakeStore,
  fp,
  OUTCOMES,
  regression,
  SUITE,
  weeklySeries,
} from './analyze-fixtures';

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
