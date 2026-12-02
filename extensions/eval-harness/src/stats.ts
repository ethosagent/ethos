import { createHash } from 'node:crypto';

const DEFAULT_WILSON_Z = 1.96;
const PAIRED_BOOTSTRAP_RESAMPLES = 10_000;

function combRatio(choose: number, from: number, k: number): number {
  if (k < 0 || k === 0) return k === 0 ? 1 : 0;
  if (k > from || choose < 0) return 0;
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

export function seededRng(seed: string): () => number {
  let counter = 0;
  return () => {
    const hash = createHash('sha256').update(seed).update('\0').update(String(counter++)).digest();
    return hash.readUInt32BE(0) / 0x1_0000_0000;
  };
}

/** Nearest-rank percentile; p is on the 0–100 scale (e.g. 2.5, 97.5, 50). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return Number.NaN;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? Number.NaN;
}

export function clusteredBootstrap(
  perTask: Array<{ c: number; n: number }>,
  opts: { resamples: number; seed: string },
): [number, number] {
  if (perTask.length === 0) {
    return [Number.NaN, Number.NaN];
  }
  const rates = perTask.map((t) => (t.n === 0 ? 0 : t.c / t.n));
  const rand = seededRng(opts.seed);
  const m = perTask.length;
  const samples: number[] = [];
  for (let r = 0; r < opts.resamples; r++) {
    let sum = 0;
    for (let i = 0; i < m; i++) {
      const j = Math.floor(rand() * m);
      sum += rates[j] ?? 0;
    }
    samples.push(sum / m);
  }
  return [percentile(samples, 2.5), percentile(samples, 97.5)];
}

export function pairedDiff(
  a: Map<string, number>,
  b: Map<string, number>,
  seed: string,
): { tasks: number; delta: number; ci95: [number, number] } {
  const shared: string[] = [];
  for (const id of a.keys()) {
    if (b.has(id)) {
      shared.push(id);
    }
  }
  const tasks = shared.length;
  if (tasks === 0) {
    return { tasks: 0, delta: 0, ci95: [0, 0] };
  }

  const diffs: number[] = [];
  for (const id of shared) {
    diffs.push((b.get(id) ?? 0) - (a.get(id) ?? 0));
  }
  const delta = diffs.reduce((acc, d) => acc + d, 0) / tasks;

  if (diffs.every((d) => d === 0)) {
    return { tasks, delta: 0, ci95: [0, 0] };
  }

  const rand = seededRng(seed);
  const bootstrap: number[] = [];
  for (let r = 0; r < PAIRED_BOOTSTRAP_RESAMPLES; r++) {
    let sum = 0;
    for (let i = 0; i < tasks; i++) {
      const j = Math.floor(rand() * tasks);
      sum += diffs[j] ?? 0;
    }
    bootstrap.push(sum / tasks);
  }

  return {
    tasks,
    delta,
    ci95: [percentile(bootstrap, 2.5), percentile(bootstrap, 97.5)],
  };
}
