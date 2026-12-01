// Parent selection (plan 05 D8, Task E2): the DGM weighting with an adaptive midpoint. Pure and
// seeded: the same eligible list, seed and generation give the same parents.
//
// Enforcers, by guarantee (rule 12):
//   - weights are s_i * h_i / sum, s_i = sigmoid(10 (alpha_i - median alpha)), h_i = 1 / (1 + n_i)
//       ............ `parentWeights`; `__tests__/selection.test.ts` "weights match the formula".
//   - alpha = 1 and other epochs never selected ... `selectParents`; "alpha = 1 ineligible", "only this epoch".
//   - other-context rows never reach here ... the caller passes `archive.eligible(pid, ctx)`, which
//       reads only train evaluations in `ctx`; "R11 other-context rows ignored".
//   - a non-finite alpha is never selected ... `selectParents` filter; "non-finite alpha excluded".
//   - reproducible ... `mulberry32` seeded by a sha256 of (run seed, generation); "seeded sampling is reproducible".

import { createHash } from 'node:crypto';
import type { EligibleVariant } from './store';

const LAMBDA = 10;

/** A 32-bit PRNG seed from any string; a hash mix, so large and negative run seeds never collide by truncation. */
function hashSeed(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0);
}

/** mulberry32: a small seeded PRNG in [0, 1). Not for security. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rngFor(seed: number, generation: number): () => number {
  return mulberry32(hashSeed(`${seed}:${generation}`));
}

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  if (s.length === 0) return 0;
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

/** Normalised p_i for `eligible` (alpha and valid-child count per variant); sums to 1. */
export function parentWeights(
  eligible: ReadonlyArray<Pick<EligibleVariant, 'alpha' | 'children'>>,
): number[] {
  // A non-finite alpha counts as 0 here (selectParents drops such variants before they get this far).
  const alphas = eligible.map((e) => (Number.isFinite(e.alpha) ? e.alpha : 0));
  const mid = median(alphas);
  const raw = eligible.map(
    (e, i) =>
      (1 / (1 + Math.exp(-LAMBDA * ((alphas[i] as number) - mid)))) * (1 / (1 + e.children)),
  );
  const total = raw.reduce((a, b) => a + b, 0);
  return raw.map((w) => (total === 0 ? 1 / raw.length : w / total));
}

/** `k` parents sampled with replacement from this epoch's variants whose alpha is below 1. */
export function selectParents(
  eligible: readonly EligibleVariant[],
  opts: { epoch: number; k: number; seed: number; generation: number },
): EligibleVariant[] {
  const pool = eligible.filter(
    (e) => e.epoch === opts.epoch && Number.isFinite(e.alpha) && e.alpha < 1,
  );
  if (pool.length === 0) return [];
  const p = parentWeights(pool);
  const rng = rngFor(opts.seed, opts.generation);
  const picked: EligibleVariant[] = [];
  for (let i = 0; i < opts.k; i++) {
    let r = rng();
    let idx = pool.length - 1;
    for (let j = 0; j < pool.length; j++) {
      r -= p[j] as number;
      if (r < 0) {
        idx = j;
        break;
      }
    }
    picked.push(pool[idx] as EligibleVariant);
  }
  return picked;
}

/** The smoke stage's task ids (D11): a seeded shuffle of the sorted ids, first `n`, stable per run. */
export function smokeSubset(taskIds: readonly string[], n: number, seed: number): string[] {
  const ids = [...taskIds].sort();
  const rng = mulberry32(hashSeed(`${seed}:smoke`));
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [ids[i], ids[j]] = [ids[j] as string, ids[i] as string];
  }
  return ids.slice(0, Math.max(0, n)).sort();
}
