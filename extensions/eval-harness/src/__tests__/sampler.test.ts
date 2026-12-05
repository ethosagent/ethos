// D11 nightly sample: stratified by category and proportional to it, per
// personality, retired and saturated excluded, both splits, seeded, budget-sized.

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  nightlySeed,
  type SampleCandidate,
  type SampleInput,
  type SampleTaskStatus,
  sampleSize,
  sampleTasks,
} from '../sampler';
import { splitOf } from '../suite/split';

function bank(personality: string, perCategory: Record<string, number>): SampleCandidate[] {
  const out: SampleCandidate[] = [];
  for (const [category, n] of Object.entries(perCategory)) {
    for (let i = 0; i < n; i++) {
      const id = `${personality}/${category}/t${i}`;
      out.push({ id, personality, category, split: splitOf(id) });
    }
  }
  return out;
}

function input(overrides: Partial<SampleInput> = {}): SampleInput {
  return {
    tasks: bank('engineer', { a: 10, b: 5, c: 5 }),
    statusOf: () => undefined,
    samplePerPersonality: 8,
    seed: 'seed-1',
    budgetUsdLeft: 100,
    perTaskBudgetCapUsd: 1,
    ...overrides,
  };
}

function countBy<T>(items: readonly T[], key: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

const categoryOfId = (id: string) => id.split('/')[1] ?? '';
const personalityOfId = (id: string) => id.split('/')[0] ?? '';

describe('sampleSize (D11 budget sizing)', () => {
  const cases: Array<{
    name: string;
    per: number;
    budget: number;
    p90?: number;
    cap: number;
    want: number;
  }> = [
    { name: 'per-personality bound wins', per: 40, budget: 100, p90: 1, cap: 5, want: 40 },
    { name: 'budget bound wins', per: 40, budget: 10, p90: 1, cap: 5, want: 10 },
    { name: 'floors the budget quotient', per: 40, budget: 10, p90: 3, cap: 5, want: 3 },
    { name: 'no p90 → per-task cap (conservative)', per: 40, budget: 10, cap: 2, want: 5 },
    { name: 'budget below one task', per: 40, budget: 0.5, p90: 1, cap: 1, want: 0 },
    { name: 'zero cost does not bound', per: 40, budget: 10, p90: 0, cap: 1, want: 40 },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(
        sampleSize({
          samplePerPersonality: c.per,
          budgetUsdLeft: c.budget,
          perTaskBudgetCapUsd: c.cap,
          ...(c.p90 !== undefined ? { p90CostPerTask: c.p90 } : {}),
        }),
      ).toBe(c.want);
    });
  }
});

describe('nightlySeed', () => {
  it('is sha256 of the ISO date', () => {
    expect(nightlySeed('2026-12-04')).toBe(createHash('sha256').update('2026-12-04').digest('hex'));
  });
});

describe('sampleTasks — stratification (D11)', () => {
  it('allocates proportionally to category size', () => {
    const result = sampleTasks(input());
    expect(result.sizeByPersonality).toEqual({ engineer: 8 });
    expect(countBy(result.taskIds, categoryOfId)).toEqual({ a: 4, b: 2, c: 2 });
  });

  it('allocates the largest remainders so the sample has exactly the size', () => {
    const result = sampleTasks(
      input({ tasks: bank('engineer', { a: 6, b: 3, c: 1 }), samplePerPersonality: 5 }),
    );
    const counts = countBy(result.taskIds, categoryOfId);
    expect(result.taskIds).toHaveLength(5);
    // Quotas 3, 1.5, 0.5: a gets its floor, the single remainder seat goes to b or c.
    expect(counts.a).toBe(3);
    expect((counts.b ?? 0) + (counts.c ?? 0)).toBe(2);
  });

  it('samples each personality independently up to the size', () => {
    const tasks = [...bank('engineer', { a: 4, b: 4 }), ...bank('coach', { x: 3 })];
    const result = sampleTasks(input({ tasks, samplePerPersonality: 4 }));
    expect(countBy(result.taskIds, personalityOfId)).toEqual({ engineer: 4, coach: 3 });
    expect(countBy(result.byPersonality.engineer ?? [], categoryOfId)).toEqual({ a: 2, b: 2 });
  });

  it('caps the sample by the budget', () => {
    const result = sampleTasks(input({ budgetUsdLeft: 3, p90CostPerTask: 1 }));
    expect(result.sizeByPersonality).toEqual({ engineer: 3 });
    expect(result.taskIds).toHaveLength(3);
  });
});

describe('sampleTasks — budget split across personalities (R19)', () => {
  const cases: Array<{
    name: string;
    counts: [number, number, number];
    budget: number;
    want: Record<string, number>;
  }> = [
    {
      name: 'equal banks share the budget equally',
      counts: [10, 10, 10],
      budget: 9,
      want: { p0: 3, p1: 3, p2: 3 },
    },
    {
      name: 'shares follow eligible task counts',
      counts: [10, 5, 5],
      budget: 8,
      want: { p0: 4, p1: 2, p2: 2 },
    },
    { name: 'floors each share', counts: [4, 4, 4], budget: 10, want: { p0: 3, p1: 3, p2: 3 } },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const tasks = c.counts.flatMap((n, i) => bank(`p${i}`, { a: n }));
      const p90 = 1;
      const result = sampleTasks(
        input({ tasks, samplePerPersonality: 40, budgetUsdLeft: c.budget, p90CostPerTask: p90 }),
      );
      expect(result.sizeByPersonality).toEqual(c.want);
      expect(countBy(result.taskIds, personalityOfId)).toEqual(c.want);
      // The planned cost of the whole sample stays within the run budget.
      expect(result.taskIds.length * p90).toBeLessThanOrEqual(c.budget);
    });
  }

  it('excluded tasks do not earn a personality budget', () => {
    const tasks = [...bank('p0', { a: 4 }), ...bank('p1', { a: 4 })];
    const result = sampleTasks(
      input({
        tasks,
        statusOf: (id) => (id.startsWith('p1/') ? 'saturated' : undefined),
        samplePerPersonality: 40,
        budgetUsdLeft: 4,
        p90CostPerTask: 1,
      }),
    );
    expect(result.sizeByPersonality).toEqual({ p0: 4 });
  });
});

describe('sampleTasks — exclusions and splits (D11)', () => {
  const statuses: Record<string, SampleTaskStatus> = {
    'engineer/a/t0': 'retired',
    'engineer/a/t1': 'saturated',
    'engineer/a/t2': 'flaky',
    'engineer/a/t3': 'active',
  };
  const statusOf = (id: string) => statuses[id];

  it('excludes retired and saturated tasks, keeps flaky and active', () => {
    const result = sampleTasks(
      input({ tasks: bank('engineer', { a: 4 }), statusOf, samplePerPersonality: 40 }),
    );
    expect(result.taskIds).toEqual(['engineer/a/t2', 'engineer/a/t3']);
  });

  it('includes both splits', () => {
    const tasks = bank('engineer', { a: 20 });
    expect(new Set(tasks.map((t) => t.split))).toEqual(new Set(['train', 'heldout']));
    const result = sampleTasks(input({ tasks, samplePerPersonality: 40 }));
    const splits = new Set(tasks.filter((t) => result.taskIds.includes(t.id)).map((t) => t.split));
    expect(splits).toEqual(new Set(['train', 'heldout']));
  });
});

describe('sampleTasks — determinism', () => {
  it('same seed, same sample, whatever the input order', () => {
    const a = sampleTasks(input());
    const b = sampleTasks(input({ tasks: [...input().tasks].reverse() }));
    expect(b.taskIds).toEqual(a.taskIds);
  });

  it('a different seed draws a different sample', () => {
    const a = sampleTasks(input({ seed: nightlySeed('2026-12-03') }));
    const b = sampleTasks(input({ seed: nightlySeed('2026-12-04') }));
    expect(b.taskIds).not.toEqual(a.taskIds);
  });
});

describe('sampleTasks — sentinels (D11, unscored)', () => {
  it('lists tasks that regressed since the baseline and were not sampled', () => {
    const tasks = bank('engineer', { a: 4 });
    const result = sampleTasks(
      input({
        tasks,
        samplePerPersonality: 1,
        statusOf: (id) => (id === 'engineer/a/t3' ? 'retired' : undefined),
        recent: {
          baseline: new Map([
            ['engineer/a/t0', 1],
            ['engineer/a/t1', 1],
            ['engineer/a/t2', 0.5],
            ['engineer/a/t3', 1],
          ]),
          latest: new Map([
            ['engineer/a/t0', 0],
            ['engineer/a/t1', 0],
            ['engineer/a/t2', 0.5],
            ['engineer/a/t3', 0],
          ]),
        },
      }),
    );
    // t2 did not move; t3 is retired; the sampled task is scored, not a sentinel.
    const regressed = ['engineer/a/t0', 'engineer/a/t1'];
    expect(result.sentinels).toEqual(regressed.filter((id) => !result.taskIds.includes(id)));
    expect(result.sentinels.length).toBeGreaterThan(0);
  });

  it('is empty without recent outcomes', () => {
    expect(sampleTasks(input()).sentinels).toEqual([]);
  });
});
