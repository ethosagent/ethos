// Metrics over the archive (plan 05 Task F1, "Metrics"): pure functions over plain rows.
//
// `SQLiteEvolutionArchive.metricsInput(personalityId)` reads the rows; nothing here touches storage,
// so every number is a function of its input (`__tests__/metrics.test.ts`).
//
// LIMITATION (rule 12): a dedupe hit (a child whose manifest is already archived) is counted in the
// run summary only, never stored, so `dedupeRate` is `null` rather than a guess. Persisting it needs
// a `generations` column (an archive schema change); not done here.
//
// LIMITATION (rule 12): `promotionRollbackRate` counts variants by their CURRENT `promotion_state`
// (one value per variant, set by `reconcilePromotions`). A restore (D20) is a `variant` candidate for
// an existing variant, so once approved the restored ancestor reads `promoted` and counts as a new
// promotion; a variant that was rolled back and then restored loses its `rolled_back` mark. Telling
// the two apart needs a per-candidate history (the candidate's kind, send or restore) in the archive,
// which `promotion_state` does not keep; the rate is therefore an approximation after a restore.

import type { VariantRow } from './types';

export interface GenerationMetricsRow {
  runId: string;
  n: number;
  /** Evaluation spend plus mutator spend of the generation. */
  costUsd: number;
  startedAt: string;
}

export interface HeldoutMetricsRow {
  queryId: string;
  variantId: string;
  suiteVersion: string;
  wins: boolean;
  createdAt: string;
  /** The contender's held-out mean in the evaluation this query used. */
  contender: number;
  /** Live's held-out mean in the same context, null when it was never stored. */
  live: number | null;
}

export interface MetricsInput {
  variants: readonly VariantRow[];
  generations: readonly GenerationMetricsRow[];
  heldout: readonly HeldoutMetricsRow[];
}

export interface HeldoutPoint {
  at: string;
  suiteVersion: string;
  contender: number;
  live: number | null;
  /** Running max of `contender` within this point's suite version (scores are not comparable across versions). */
  best: number;
}

export function bestHeldoutSeries(input: MetricsInput): HeldoutPoint[] {
  const bestByVersion = new Map<string, number>();
  return input.heldout.map((r) => {
    const best = Math.max(
      bestByVersion.get(r.suiteVersion) ?? Number.NEGATIVE_INFINITY,
      r.contender,
    );
    bestByVersion.set(r.suiteVersion, best);
    return {
      at: r.createdAt,
      suiteVersion: r.suiteVersion,
      contender: r.contender,
      live: r.live,
      best,
    };
  });
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? (s[mid] ?? null) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

export function costPerGeneration(
  input: MetricsInput,
  runId?: string,
): {
  points: Array<{ runId: string; n: number; at: string; costUsd: number }>;
  median: number | null;
} {
  const points = input.generations
    .filter((g) => runId === undefined || g.runId === runId)
    .map((g) => ({ runId: g.runId, n: g.n, at: g.startedAt, costUsd: g.costUsd }));
  return { points, median: median(points.map((p) => p.costUsd)) };
}

/** `rolled_back / (promoted + rolled_back)`: a rolled-back variant was promoted once. */
export function promotionRollbackRate(input: MetricsInput): {
  promoted: number;
  rolledBack: number;
  rate: number | null;
} {
  const rolledBack = input.variants.filter((x) => x.promotionState === 'rolled_back').length;
  const promoted =
    input.variants.filter((x) => x.promotionState === 'promoted').length + rolledBack;
  return { promoted, rolledBack, rate: promoted === 0 ? null : rolledBack / promoted };
}

/** Admitted over evaluated mutation children (`invalid` never ran; roots and restores are not proposals). */
export function admissionRate(input: MetricsInput): {
  admitted: number;
  evaluated: number;
  rate: number | null;
} {
  const kids = input.variants.filter(
    (x) => x.origin === 'mutation' && (x.status === 'admitted' || x.status === 'rejected'),
  );
  const admitted = kids.filter((x) => x.status === 'admitted').length;
  return {
    admitted,
    evaluated: kids.length,
    rate: kids.length === 0 ? null : admitted / kids.length,
  };
}

/** See the LIMITATION above: always null today. */
export function dedupeRate(_input: MetricsInput): number | null {
  return null;
}

export function quotaUsedBySuite(
  input: MetricsInput,
  max: number,
): Array<{ suiteVersion: string; used: number; max: number }> {
  const counts = new Map<string, number>();
  for (const r of input.heldout) counts.set(r.suiteVersion, (counts.get(r.suiteVersion) ?? 0) + 1);
  return [...counts].map(([suiteVersion, used]) => ({ suiteVersion, used, max }));
}

/** Variants with a held-out win, by why they were admitted: `better`, or novelty (`pareto:N`, `cell:(x,y)`). */
export function winShare(input: MetricsInput): { better: number; novelty: number; wins: number } {
  const winners = new Set(input.heldout.filter((r) => r.wins).map((r) => r.variantId));
  let better = 0;
  let novelty = 0;
  for (const x of input.variants) {
    if (!winners.has(x.id)) continue;
    if (x.statusReason === 'better') better++;
    else if (x.statusReason?.startsWith('pareto:') || x.statusReason?.startsWith('cell:'))
      novelty++;
  }
  return { better, novelty, wins: better + novelty };
}

export interface EvolutionMetrics {
  bestHeldout: HeldoutPoint[];
  costPerGeneration: ReturnType<typeof costPerGeneration>;
  rollback: ReturnType<typeof promotionRollbackRate>;
  admission: ReturnType<typeof admissionRate>;
  dedupeRate: number | null;
  quota: ReturnType<typeof quotaUsedBySuite>;
  winShare: ReturnType<typeof winShare>;
}

export function computeMetrics(
  input: MetricsInput,
  cfg: { maxQueriesPerVersion: number },
): EvolutionMetrics {
  return {
    bestHeldout: bestHeldoutSeries(input),
    costPerGeneration: costPerGeneration(input),
    rollback: promotionRollbackRate(input),
    admission: admissionRate(input),
    dedupeRate: dedupeRate(input),
    quota: quotaUsedBySuite(input, cfg.maxQueriesPerVersion),
    winShare: winShare(input),
  };
}
