import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  clusteredBootstrap,
  pairedDiff,
  passAtK,
  passHatK,
  percentile,
  seededRng,
  wilson,
} from '../stats';

const __dirname = dirname(fileURLToPath(import.meta.url));
const statsSource = readFileSync(join(__dirname, '../stats.ts'), 'utf8');
const rngSource = readFileSync(join(__dirname, '../../../batch-runner/src/pool.ts'), 'utf8');

function comb(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k === 0) return 1;
  let num = 1;
  let den = 1;
  for (let i = 0; i < k; i++) {
    num *= n - i;
    den *= i + 1;
  }
  return num / den;
}

function brutePassAtK(n: number, c: number, k: number): number {
  if (k === 0) return 0;
  if (k > n) return 0;
  const fail = n - c;
  const total = comb(n, k);
  if (total === 0) return 0;
  const allFail = comb(fail, k);
  return 1 - allFail / total;
}

describe('stats.ts hygiene', () => {
  it('does not use Math.random', () => {
    expect(statsSource).not.toMatch(/Math\.random/);
    expect(rngSource).not.toMatch(/Math\.random/);
  });
});

describe('wilson', () => {
  it('Wilson(15, 20) matches the closed form to 1e-9', () => {
    const [lo, hi] = wilson(15, 20);
    expect(lo).toBeCloseTo(0.5312949900419365, 9);
    expect(hi).toBeCloseTo(0.888139947210597, 9);
  });

  it('Wilson(0, n) has lower bound 0', () => {
    for (const n of [1, 5, 20, 100]) {
      const [lo] = wilson(0, n);
      expect(lo).toBe(0);
    }
  });
});

describe('passAtK', () => {
  it('equals brute-force enumeration for all n ≤ 8', () => {
    for (let n = 0; n <= 8; n++) {
      for (let c = 0; c <= n; c++) {
        for (let k = 0; k <= n; k++) {
          expect(passAtK(n, c, k)).toBeCloseTo(brutePassAtK(n, c, k), 12);
        }
      }
    }
  });

  it('equals 1 when n − c < k', () => {
    expect(passAtK(10, 7, 4)).toBe(1);
    expect(passAtK(5, 1, 5)).toBe(1);
  });
});

describe('passHatK', () => {
  it('equals 1 when c = n', () => {
    expect(passHatK(10, 10, 1)).toBe(1);
    expect(passHatK(10, 10, 3)).toBe(1);
    expect(passHatK(8, 8, 8)).toBe(1);
  });
});

describe('seededRng', () => {
  it('is deterministic for the same seed', () => {
    const a = seededRng('cluster-seed-1');
    const b = seededRng('cluster-seed-1');
    const valsA = Array.from({ length: 5 }, () => a());
    const valsB = Array.from({ length: 5 }, () => b());
    expect(valsA).toEqual(valsB);
  });
});

describe('clusteredBootstrap', () => {
  it('is deterministic for one seed', () => {
    const perTask = [
      { c: 8, n: 10 },
      { c: 3, n: 5 },
      { c: 1, n: 2 },
    ];
    const opts = { resamples: 500, seed: 'bootstrap-determinism' };
    const first = clusteredBootstrap(perTask, opts);
    const second = clusteredBootstrap(perTask, opts);
    expect(first).toEqual(second);
    expect(first[0]).toBeLessThanOrEqual(first[1]);
  });
});

describe('pairedDiff', () => {
  it('uses only shared tasks', () => {
    const a = new Map([
      ['t1', 0.5],
      ['t2', 0.5],
      ['t3', 1.0],
    ]);
    const b = new Map([
      ['t1', 0.7],
      ['t2', 0.9],
      ['t4', 0.0],
    ]);
    const { tasks, delta, before, now } = pairedDiff(a, b, 'pair-shared');
    expect(tasks).toBe(2);
    expect(delta).toBeCloseTo(0.3, 10);
    // Both pass rates over the same shared tasks: they subtract to the delta.
    expect(before).toBeCloseTo(0.5, 10);
    expect(now).toBeCloseTo(0.8, 10);
    expect(now - before).toBeCloseTo(delta, 10);
  });

  it('gives CI [0, 0] for identical runs', () => {
    const scores = new Map([
      ['a', 0.75],
      ['b', 0.5],
      ['c', 1.0],
    ]);
    const result = pairedDiff(scores, scores, 'pair-identical');
    expect(result.tasks).toBe(3);
    expect(result.delta).toBe(0);
    expect(result.ci95).toEqual([0, 0]);
  });
});

describe('percentile', () => {
  it('returns NaN for an empty sample', () => {
    expect(Number.isNaN(percentile([], 50))).toBe(true);
  });

  it('picks nearest-rank order statistics', () => {
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
    expect(percentile([10, 20, 30, 40], 90)).toBe(40);
  });
});
