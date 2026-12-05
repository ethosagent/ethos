import { seededRng } from '@ethosagent/batch-runner';

export { seededRng };

const DEFAULT_WILSON_Z = 1.96;
const PAIRED_BOOTSTRAP_RESAMPLES = 10_000;

/** C(choose,k)/C(from,k); callers guarantee 0 < k <= choose and k <= from. */
function combRatio(choose: number, from: number, k: number): number {
  let ratio = 1;
  for (let i = 0; i < k; i++) {
    ratio *= (choose - i) / (from - i);
  }
  return ratio;
}

export function wilson(passed: number, n: number, z = DEFAULT_WILSON_Z): [number, number] {
  if (n <= 0) {
    return [0, 0];
  }
  const p = passed / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const radicand = (p * (1 - p) + z2 / (4 * n)) / n;
  const margin = z * Math.sqrt(Math.max(0, radicand));
  const lower = (center - margin) / denom;
  const upper = (center + margin) / denom;
  return [Math.max(0, lower), Math.min(1, upper)];
}

/** pass@k: 1 − C(n−c,k)/C(n,k) in product form */
export function passAtK(n: number, c: number, k: number): number {
  if (k <= 0 || k > n) {
    return 0;
  }
  if (n - c < k) {
    return 1;
  }
  return 1 - combRatio(n - c, n, k);
}

/** pass^k: C(c,k)/C(n,k) */
export function passHatK(n: number, c: number, k: number): number {
  if (k < 0 || k > n || k > c) {
    return 0;
  }
  if (k === 0) {
    return 1;
  }
  return combRatio(c, n, k);
}

function nearestRank(sorted: readonly number[], p: number): number {
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? Number.NaN;
}

/** Nearest-rank percentile; p is on the 0–100 scale (e.g. 2.5, 97.5, 50). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return Number.NaN;
  }
  return nearestRank(
    [...values].sort((a, b) => a - b),
    p,
  );
}

/** 95% percentile-bootstrap CI of the mean of `values`; one RNG draw per element per resample. */
function bootstrapMeanCi(
  values: readonly number[],
  resamples: number,
  seed: string,
): [number, number] {
  const rand = seededRng(seed);
  const m = values.length;
  const samples: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < m; i++) {
      const j = Math.floor(rand() * m);
      sum += values[j] ?? 0;
    }
    samples.push(sum / m);
  }
  samples.sort((a, b) => a - b);
  return [nearestRank(samples, 2.5), nearestRank(samples, 97.5)];
}

export function clusteredBootstrap(
  perTask: Array<{ c: number; n: number }>,
  opts: { resamples: number; seed: string },
): [number, number] {
  if (perTask.length === 0) {
    return [Number.NaN, Number.NaN];
  }
  const rates = perTask.map((t) => (t.n === 0 ? 0 : t.c / t.n));
  return bootstrapMeanCi(rates, opts.resamples, opts.seed);
}

/**
 * Paired difference `b − a` over the tasks both maps score. `before` / `now`
 * are the mean rates of `a` / `b` over that same shared set, so
 * `now − before === delta` (up to float rounding).
 */
export function pairedDiff(
  a: Map<string, number>,
  b: Map<string, number>,
  seed: string,
): { tasks: number; delta: number; ci95: [number, number]; before: number; now: number } {
  const shared = [...a.keys()].filter((id) => b.has(id));
  const tasks = shared.length;
  if (tasks === 0) {
    return { tasks: 0, delta: 0, ci95: [0, 0], before: 0, now: 0 };
  }
  const mean = (m: Map<string, number>) =>
    shared.reduce((acc, id) => acc + (m.get(id) ?? 0), 0) / tasks;
  const before = mean(a);
  const now = mean(b);
  const diffs = shared.map((id) => (b.get(id) ?? 0) - (a.get(id) ?? 0));
  if (diffs.every((d) => d === 0)) {
    return { tasks, delta: 0, ci95: [0, 0], before, now };
  }
  const delta = diffs.reduce((acc, d) => acc + d, 0) / tasks;
  return {
    tasks,
    delta,
    ci95: bootstrapMeanCi(diffs, PAIRED_BOOTSTRAP_RESAMPLES, seed),
    before,
    now,
  };
}
