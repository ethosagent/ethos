import { describe, expect, it } from 'vitest';
import {
  admissionRate,
  bestHeldoutSeries,
  computeMetrics,
  costPerGeneration,
  dedupeRate,
  type HeldoutMetricsRow,
  type MetricsInput,
  promotionRollbackRate,
  quotaUsedBySuite,
  winShare,
} from '../metrics';
import type { VariantRow } from '../types';

let n = 0;
function v(over: Partial<VariantRow> = {}): VariantRow {
  n++;
  return {
    id: `v${n}`,
    personalityId: 'sage',
    parentId: null,
    epoch: 0,
    origin: 'mutation',
    manifest: { 'SOUL.md': 'h', 'toolset.yaml': null, 'config.yaml': null },
    op: null,
    status: 'admitted',
    statusReason: 'better',
    toolBucket: 0,
    promptBucket: 0,
    staticPromptBytes: 1,
    runId: 'r1',
    generation: 1,
    promotionState: 'none',
    candidateId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}
const q = (over: Partial<HeldoutMetricsRow>): HeldoutMetricsRow => ({
  queryId: 'q',
  variantId: 'a',
  suiteVersion: 's1',
  wins: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  contender: 0.5,
  live: 0.5,
  ...over,
});
const empty: MetricsInput = { variants: [], generations: [], heldout: [] };

describe('bestHeldoutSeries', () => {
  it('is the running max of the contender score, alongside live', () => {
    const s = bestHeldoutSeries({
      ...empty,
      heldout: [
        q({ queryId: '1', contender: 0.4, live: 0.5 }),
        q({ queryId: '2', contender: 0.7, live: 0.5 }),
        q({ queryId: '3', contender: 0.6, live: null }),
      ],
    });
    expect(s.map((p) => p.best)).toEqual([0.4, 0.7, 0.7]);
    expect(s.map((p) => p.live)).toEqual([0.5, 0.5, null]);
    expect(s.map((p) => p.contender)).toEqual([0.4, 0.7, 0.6]);
  });
  it('restarts the running max when the suite version changes (scores are not comparable)', () => {
    const s = bestHeldoutSeries({
      ...empty,
      heldout: [
        q({ contender: 0.9, suiteVersion: 's1' }),
        q({ contender: 0.3, suiteVersion: 's2' }),
      ],
    });
    expect(s.map((p) => p.best)).toEqual([0.9, 0.3]);
  });
  it('keeps one running max per suite version, even when versions interleave', () => {
    const s = bestHeldoutSeries({
      ...empty,
      heldout: [
        q({ contender: 0.9, suiteVersion: 's1' }),
        q({ contender: 0.3, suiteVersion: 's2' }),
        q({ contender: 0.5, suiteVersion: 's1' }),
        q({ contender: 0.4, suiteVersion: 's2' }),
      ],
    });
    expect(s.map((p) => p.best)).toEqual([0.9, 0.3, 0.9, 0.4]);
  });
  it('is empty without queries', () => expect(bestHeldoutSeries(empty)).toEqual([]));
});

describe('costPerGeneration', () => {
  const generations = [
    { runId: 'r1', n: 1, costUsd: 1, startedAt: 'a' },
    { runId: 'r1', n: 2, costUsd: 3, startedAt: 'b' },
    { runId: 'r2', n: 1, costUsd: 2, startedAt: 'c' },
  ];
  it('reports every generation and the median', () => {
    const r = costPerGeneration({ ...empty, generations });
    expect(r.points).toHaveLength(3);
    expect(r.median).toBe(2);
  });
  it('filters by run and takes the even-count median as the mean of the middle two', () => {
    const r = costPerGeneration({ ...empty, generations }, 'r1');
    expect(r.points.map((p) => p.costUsd)).toEqual([1, 3]);
    expect(r.median).toBe(2);
  });
  it('median is null with no generations', () =>
    expect(costPerGeneration(empty).median).toBeNull());
});

describe('promotionRollbackRate', () => {
  it('is rolled_back over everything that was ever promoted', () => {
    const variants = [
      v({ promotionState: 'promoted' }),
      v({ promotionState: 'promoted' }),
      v({ promotionState: 'promoted' }),
      v({ promotionState: 'rolled_back' }),
      v({ promotionState: 'pending' }),
    ];
    expect(promotionRollbackRate({ ...empty, variants })).toEqual({
      promoted: 4,
      rolledBack: 1,
      rate: 0.25,
    });
  });
  it('rate is null when nothing was promoted', () =>
    expect(promotionRollbackRate(empty).rate).toBeNull());
});

describe('admissionRate and dedupeRate', () => {
  it('admitted over evaluated mutation children; roots, invalid and restores do not count', () => {
    const variants = [
      v({ status: 'admitted' }),
      v({ status: 'rejected' }),
      v({ status: 'rejected' }),
      v({ status: 'invalid' }),
      v({ status: 'root', origin: 'live' }),
      v({ status: 'admitted', origin: 'restore' }),
    ];
    expect(admissionRate({ ...empty, variants })).toEqual({
      admitted: 1,
      evaluated: 3,
      rate: 1 / 3,
    });
  });
  it('dedupe hits are not stored, so the rate is unknown rather than zero', () => {
    expect(dedupeRate(empty)).toBeNull();
  });
});

describe('quotaUsedBySuite', () => {
  it('counts queries per suite version against the cap', () => {
    const r = quotaUsedBySuite(
      { ...empty, heldout: [q({}), q({}), q({ suiteVersion: 's2' })] },
      20,
    );
    expect(r).toEqual([
      { suiteVersion: 's1', used: 2, max: 20 },
      { suiteVersion: 's2', used: 1, max: 20 },
    ]);
  });
});

describe('winShare', () => {
  it('splits winning variants by why they were admitted: better vs novelty', () => {
    const variants = [
      v({ id: 'a', statusReason: 'better' }),
      v({ id: 'b', statusReason: 'pareto:2' }),
      v({ id: 'c', statusReason: 'cell:(1,2)' }),
    ];
    const heldout = [
      q({ variantId: 'a', wins: true }),
      q({ variantId: 'b', wins: true }),
      q({ variantId: 'b', wins: true }),
      q({ variantId: 'c', wins: false }),
    ];
    expect(winShare({ variants, generations: [], heldout })).toEqual({
      better: 1,
      novelty: 1,
      wins: 2,
    });
  });
});

describe('computeMetrics', () => {
  it('bundles every metric', () => {
    const m = computeMetrics(empty, { maxQueriesPerVersion: 20 });
    expect(Object.keys(m).sort()).toEqual([
      'admission',
      'bestHeldout',
      'costPerGeneration',
      'dedupeRate',
      'quota',
      'rollback',
      'winShare',
    ]);
  });
});
