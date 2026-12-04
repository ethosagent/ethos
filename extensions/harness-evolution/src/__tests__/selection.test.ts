import { describe, expect, it } from 'vitest';
import { parentWeights, selectParents, smokeSubset } from '../selection';
import type { EligibleVariant } from '../store';
import { SQLiteEvolutionArchive } from '../store';
import type { VariantRow } from '../types';

const v = (id: string, alpha: number, children: number, epoch = 0): EligibleVariant => ({
  id,
  personalityId: 'sage',
  parentId: null,
  epoch,
  origin: 'live',
  manifest: {} as VariantRow['manifest'],
  op: null,
  status: 'admitted',
  statusReason: null,
  toolBucket: 0,
  promptBucket: 0,
  staticPromptBytes: 0,
  runId: null,
  generation: null,
  promotionState: 'none',
  candidateId: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  alpha,
  children,
});

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

describe('parent selection (D8)', () => {
  it('weights match the formula for a fixed archive', () => {
    // alpha [0.5, 0.6, 0.62], children [0, 3, 2], alpha_mid = median = 0.6, lambda = 10.
    const raw = [
      sigmoid(10 * (0.5 - 0.6)) * (1 / 1),
      sigmoid(0) * (1 / 4),
      sigmoid(10 * (0.62 - 0.6)) * (1 / 3),
    ];
    const total = raw.reduce((a, b) => a + b, 0);
    const p = parentWeights([v('a', 0.5, 0), v('b', 0.6, 3), v('c', 0.62, 2)]);
    expect(p[0]).toBeCloseTo(0.2689 / 0.57717, 3);
    expect(p[1]).toBeCloseTo(0.125 / 0.57717, 3);
    expect(p[2]).toBeCloseTo(0.18327 / 0.57717, 3);
    p.forEach((x, i) => {
      expect(x).toBeCloseTo((raw[i] ?? 0) / total, 12);
    });
    expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });

  it('alpha = 1 ineligible', () => {
    const picked = selectParents([v('a', 1, 0), v('b', 0.4, 0)], {
      epoch: 0,
      k: 5,
      seed: 1,
      generation: 1,
    });
    expect(picked.map((x) => x.id)).toEqual(['b', 'b', 'b', 'b', 'b']);
    expect(selectParents([v('a', 1, 0)], { epoch: 0, k: 2, seed: 1, generation: 1 })).toEqual([]);
  });

  it('only this epoch is eligible', () => {
    const picked = selectParents([v('old', 0.4, 0, 0), v('new', 0.4, 0, 1)], {
      epoch: 1,
      k: 3,
      seed: 7,
      generation: 1,
    });
    expect(new Set(picked.map((x) => x.id))).toEqual(new Set(['new']));
  });

  it('R11 other-context rows ignored', () => {
    // The archive is the context filter: `eligible(pid, ctx)` returns only rows with a complete
    // train evaluation in `ctx`, so a variant measured elsewhere never reaches selectParents.
    const a = new SQLiteEvolutionArchive(':memory:');
    try {
      const row = { ...v('x', 0, 0) } as VariantRow & Partial<EligibleVariant>;
      delete row.alpha;
      delete row.children;
      a.insertVariant({ ...row, status: 'root', createdAt: 'z' });
      a.recordEvaluation(
        {
          id: 'e1',
          variantId: 'x',
          contextHash: 'ctxA',
          split: 'train',
          stage: 'full',
          suiteVersion: 'v',
          n: 1,
          meanScore: 0.5,
          passes: 0,
          verifiedShare: 0,
          costUsd: 0,
          stoppedBy: 'complete',
          createdAt: 'z',
        },
        [],
      );
      expect(a.eligible('sage', 'ctxA').map((e) => e.id)).toEqual(['x']);
      expect(a.eligible('sage', 'ctxB')).toEqual([]);
    } finally {
      a.close();
    }
  });

  it('seeded sampling is reproducible, and the generation changes the stream', () => {
    const pool = [v('a', 0.3, 0), v('b', 0.5, 1), v('c', 0.7, 0), v('d', 0.4, 2)];
    const run = (seed: number, generation: number) =>
      selectParents(pool, { epoch: 0, k: 12, seed, generation })
        .map((x) => x.id)
        .join('');
    expect(run(42, 1)).toBe(run(42, 1));
    expect(run(42, 1)).not.toBe(run(43, 1));
    expect(run(42, 1)).not.toBe(run(42, 2));
  });

  it('k with replacement: more draws than candidates, repeats allowed', () => {
    const picked = selectParents([v('a', 0.3, 0), v('b', 0.5, 0)], {
      epoch: 0,
      k: 20,
      seed: 3,
      generation: 1,
    });
    expect(picked).toHaveLength(20);
    expect(new Set(picked.map((x) => x.id)).size).toBeLessThanOrEqual(2);
  });

  it('a variant with more children is drawn less often', () => {
    const picked = selectParents([v('few', 0.5, 0), v('many', 0.5, 9)], {
      epoch: 0,
      k: 400,
      seed: 5,
      generation: 1,
    });
    const few = picked.filter((x) => x.id === 'few').length;
    expect(few).toBeGreaterThan(300); // expected share 10/11
  });

  it('smoke subset is stable per seed, sorted-input independent and sized', () => {
    const ids = ['t5', 't1', 't3', 't2', 't4', 't6'];
    const a = smokeSubset(ids, 3, 9);
    expect(a).toHaveLength(3);
    expect(smokeSubset([...ids].reverse(), 3, 9)).toEqual(a);
    expect(smokeSubset(ids, 10, 9)).toHaveLength(6);
  });
});

describe('selection hardening (Phase E review)', () => {
  it('non-finite alpha excluded: never selected, weights stay finite', () => {
    const pool = [v('a', 0.5, 0), v('nan', Number.NaN, 0), v('inf', Number.POSITIVE_INFINITY, 0)];
    const picked = selectParents(pool, { epoch: 0, k: 20, seed: 1, generation: 1 });
    expect(picked.every((p) => p.id === 'a')).toBe(true);
    const w = parentWeights(pool);
    expect(w.every(Number.isFinite)).toBe(true);
    expect(w.reduce((x, y) => x + y, 0)).toBeCloseTo(1, 10);
  });

  it('seeds above 32 bits are not truncated: 0 and 4294967296 differ', () => {
    const pool = Array.from({ length: 6 }, (_, i) => v(`p${i}`, 0.1 * i, 0));
    const seq = (seed: number) =>
      selectParents(pool, { epoch: 0, k: 30, seed, generation: 1 }).map((p) => p.id);
    expect(seq(0)).not.toEqual(seq(2 ** 32));
    expect(seq(2 ** 32)).toEqual(seq(2 ** 32));
    const ids = Array.from({ length: 30 }, (_, i) => `t${i}`);
    expect(smokeSubset(ids, 10, 0)).not.toEqual(smokeSubset(ids, 10, 2 ** 32));
  });
});
