// D11 — the nightly sample. Pure: wiring supplies the tasks, their statuses
// (eval-store `taskStatus`) and the cost estimate. Pinned by
// `__tests__/sampler.test.ts`.

import { createHash } from 'node:crypto';
import type { EvalSplit } from './suite/split';

/** Mirrors eval-store's `EvalTaskStatus`; eval-harness does not import the store. */
export type SampleTaskStatus = 'active' | 'flaky' | 'saturated' | 'retired';

/** D11: retired and saturated tasks never enter the nightly sample. */
const EXCLUDED: ReadonlySet<SampleTaskStatus> = new Set(['retired', 'saturated']);

export interface SampleCandidate {
  id: string;
  personality: string;
  category: string;
  split: EvalSplit;
}

export interface SampleSizeInput {
  /** `evalSuite.nightly.samplePerPersonality` (D11 default 40). */
  samplePerPersonality: number;
  budgetUsdLeft: number;
  /** p90 per-task cost of the last valid weekly run; absent → `perTaskBudgetCapUsd`. */
  p90CostPerTask?: number;
  /** The largest per-task `budget.maxCostUsd`: the conservative estimate with no history. */
  perTaskBudgetCapUsd: number;
}

export interface SampleInput extends SampleSizeInput {
  tasks: readonly SampleCandidate[];
  /** Status from `eval_task_status`; `undefined` means active. */
  statusOf: (taskId: string) => SampleTaskStatus | undefined;
  /** `nightlySeed(date)` for the cron; any string for an ad hoc sample. */
  seed: string;
  /**
   * Per-task pass rates of the baseline (last valid weekly) and the latest
   * valid run. When given, tasks that dropped are listed as sentinels.
   */
  recent?: { baseline: ReadonlyMap<string, number>; latest: ReadonlyMap<string, number> };
}

export interface SampleResult {
  /**
   * Per personality, the sample size actually used (D11): sized against its
   * share of `budgetUsdLeft`, proportional to its eligible task count (R19).
   */
  sizeByPersonality: Record<string, number>;
  /** Sampled task ids, sorted. */
  taskIds: string[];
  byPersonality: Record<string, string[]>;
  /**
   * D11: recently regressed tasks that were not sampled, sorted. Shown
   * unscored, since a "recent failures" sample would bias the estimate.
   * Empty when `recent` is not supplied.
   */
  sentinels: string[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** D11: the nightly seed is `sha256(ISO date)`. */
export function nightlySeed(isoDate: string): string {
  return sha256(isoDate);
}

/** D11: `min(samplePerPersonality, floor(budgetUsdLeft / p90CostPerTask))`; a cost ≤ 0 does not bound. */
export function sampleSize(input: SampleSizeInput): number {
  const per = Math.max(0, Math.floor(input.samplePerPersonality));
  const cost = input.p90CostPerTask ?? input.perTaskBudgetCapUsd;
  if (!(cost > 0)) return per;
  return Math.max(0, Math.min(per, Math.floor(input.budgetUsdLeft / cost)));
}

/** A seeded order independent of input order: by `sha256(seed‖key)`, then key. */
function seededOrder(seed: string, keys: readonly string[]): string[] {
  const ranked = keys.map((key) => ({ key, rank: sha256(`${seed}\0${key}`) }));
  ranked.sort((a, b) => codeUnitCompare(a.rank, b.rank) || codeUnitCompare(a.key, b.key));
  return ranked.map((r) => r.key);
}

/**
 * Largest-remainder allocation of `n` seats over categories, proportional to
 * their sizes. Ties on the remainder go in seeded order.
 */
function allocate(
  n: number,
  sizes: ReadonlyMap<string, number>,
  seed: string,
): Map<string, number> {
  const total = [...sizes.values()].reduce((sum, v) => sum + v, 0);
  const seats = new Map<string, number>();
  if (total === 0 || n <= 0) return seats;
  const tieOrder = seededOrder(`${seed}\0category`, [...sizes.keys()]);
  const remainders: Array<{ category: string; frac: number; tie: number }> = [];
  let given = 0;
  for (const [category, size] of sizes) {
    const quota = (n * size) / total;
    const floor = Math.floor(quota);
    seats.set(category, floor);
    given += floor;
    remainders.push({ category, frac: quota - floor, tie: tieOrder.indexOf(category) });
  }
  remainders.sort((a, b) => b.frac - a.frac || a.tie - b.tie);
  for (const r of remainders) {
    if (given >= n) break;
    seats.set(r.category, (seats.get(r.category) ?? 0) + 1);
    given += 1;
  }
  return seats;
}

/**
 * D11: a stratified random sample per personality, stratified by category and
 * proportional to it, over both splits, excluding retired and saturated
 * tasks. Deterministic in `seed`. The run budget is split across the
 * personalities by eligible task count before each is sized (R19), so the
 * whole sample plans at most `budgetUsdLeft`.
 */
export function sampleTasks(input: SampleInput): SampleResult {
  const eligible = input.tasks.filter((t) => {
    const status = input.statusOf(t.id);
    return status === undefined || !EXCLUDED.has(status);
  });

  const byPersonalityCategory = new Map<string, Map<string, string[]>>();
  for (const task of eligible) {
    const categories = byPersonalityCategory.get(task.personality) ?? new Map<string, string[]>();
    const ids = categories.get(task.category) ?? [];
    ids.push(task.id);
    categories.set(task.category, ids);
    byPersonalityCategory.set(task.personality, categories);
  }

  const byPersonality: Record<string, string[]> = {};
  const sizeByPersonality: Record<string, number> = {};
  const taskIds: string[] = [];
  const personalities = [...byPersonalityCategory.keys()].sort(codeUnitCompare);
  for (const personality of personalities) {
    const categories = byPersonalityCategory.get(personality) ?? new Map<string, string[]>();
    const available = [...categories.values()].reduce((sum, ids) => sum + ids.length, 0);
    const size = sampleSize({
      ...input,
      budgetUsdLeft: (input.budgetUsdLeft * available) / eligible.length,
    });
    sizeByPersonality[personality] = Math.min(size, available);
    const sizes = new Map([...categories].map(([c, ids]) => [c, ids.length] as const));
    const seats = allocate(Math.min(size, available), sizes, `${input.seed}\0${personality}`);
    const picked: string[] = [];
    for (const [category, ids] of categories) {
      const take = seats.get(category) ?? 0;
      picked.push(...seededOrder(input.seed, ids).slice(0, take));
    }
    picked.sort(codeUnitCompare);
    if (picked.length > 0) byPersonality[personality] = picked;
    taskIds.push(...picked);
  }
  taskIds.sort(codeUnitCompare);

  const sampled = new Set(taskIds);
  const sentinels: string[] = [];
  if (input.recent !== undefined) {
    for (const task of input.tasks) {
      if (sampled.has(task.id) || input.statusOf(task.id) === 'retired') continue;
      const before = input.recent.baseline.get(task.id);
      const after = input.recent.latest.get(task.id);
      if (before !== undefined && after !== undefined && after < before) sentinels.push(task.id);
    }
    sentinels.sort(codeUnitCompare);
  }

  return { sizeByPersonality, taskIds, byPersonality, sentinels };
}
