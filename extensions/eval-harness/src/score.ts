// D9 — run scoring, pure. `publishableReport` (report.ts) and `runEvalSuite`
// (wiring) share `pass1WithCi`. Pinned by `__tests__/score.test.ts`.

import { clusteredBootstrap, passAtK, passHatK, percentile, wilson } from './stats';
import type { EvalSplit } from './suite/split';
import type { AttemptOutcome, RunStatus } from './suite-runner';

/** Resamples of the task-clustered bootstrap (D9). */
export const BOOTSTRAP_RESAMPLES = 10_000;
/** D15: a budget-stopped run (or suite) counts only with ≥ 80% of its planned attempts. */
export const COVERAGE_THRESHOLD = 0.8;
/** D10: above 5% infra errors the run (or suite) is invalid. */
export const INFRA_INVALID_RATE = 0.05;

/** A suite's own validity inside a run (ruling R11): another suite cannot change it. */
export type SuiteStatus = 'valid' | 'invalid';

export interface SuiteScore {
  suiteId: string;
  split: EvalSplit | 'all';
  /** `suiteFingerprintKey` of this suite's D13 fingerprint, not the run's key. */
  fingerprintKey: string;
  /** `suiteStatus` over this suite's attempts; trend and alerts read this, not the run status. */
  status: SuiteStatus;
  /** Tasks with at least one scored (non-`infra_error`) attempt. */
  tasks: number;
  /** Scored attempts; `infra_error` attempts are counted in the run's `infraErrorRate`. */
  attempts: number;
  pass1: number;
  ci95: [number, number];
  passAtK?: Record<number, number>;
  passHatK?: Record<number, number>;
  costMedianUsd: number;
  /** Total cost of the scored attempts over the passing attempts; `null` with no pass. */
  costPerPassUsd: number | null;
  latencyP50Ms: number;
  latencyP90Ms: number;
  /** Median of input + output tokens per attempt. */
  tokensMedian: number;
  /**
   * D10 (R14): flaky tasks of this split, left out of `tasks`/`pass1`/`ci95`
   * and reported here instead. Set by `runEvalSuite` from `eval_task_status`.
   */
  flakyTasks?: number;
  flakyTaskIds?: string[];
  /**
   * U6 (`suiteHealth`): this suite's infra-error share and the share of its
   * planned attempts that ran, over every attempt of the suite. Absent on
   * runs recorded before they were persisted.
   */
  infraErrorRate?: number;
  coverage?: number;
}

export interface ScoredAttempt {
  taskId: string;
  outcome: AttemptOutcome;
  costUsd: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

type TaskCell = { c: number; n: number };

/** Per-task (passes, attempts), `infra_error` excluded (D10); `agent_error` counts as a fail. */
function perTaskCells(attempts: ReadonlyArray<Pick<ScoredAttempt, 'taskId' | 'outcome'>>) {
  const perTask = new Map<string, TaskCell>();
  for (const a of attempts) {
    if (a.outcome === 'infra_error') continue;
    const cell = perTask.get(a.taskId) ?? { c: 0, n: 0 };
    cell.n += 1;
    if (a.outcome === 'pass') cell.c += 1;
    perTask.set(a.taskId, cell);
  }
  return [...perTask.values()];
}

/**
 * D9: pass@1 is the mean over tasks of per-task c/n, `infra_error` excluded.
 * Wilson when every scored task has exactly one attempt, else the
 * task-clustered bootstrap seeded by `seed`. NaN with no scored task.
 */
export function pass1WithCi(
  attempts: ReadonlyArray<Pick<ScoredAttempt, 'taskId' | 'outcome'>>,
  seed: string,
): { pass1: number; ci95: [number, number] } {
  const cells = perTaskCells(attempts);
  if (cells.length === 0) {
    return { pass1: Number.NaN, ci95: [Number.NaN, Number.NaN] };
  }
  const pass1 = cells.reduce((sum, t) => sum + t.c / t.n, 0) / cells.length;
  if (cells.every((t) => t.n === 1)) {
    const passes = cells.reduce((sum, t) => sum + t.c, 0);
    return { pass1, ci95: wilson(passes, cells.length) };
  }
  return { pass1, ci95: clusteredBootstrap(cells, { resamples: BOOTSTRAP_RESAMPLES, seed }) };
}

/**
 * R11: a suite is valid unless the run failed, it has no attempt, its own
 * infra-error rate exceeds 5%, or it ran under 80% of its planned attempts.
 * A run marked `invalid` by another suite's infra errors leaves it valid.
 */
export function suiteStatus(input: {
  runStatus: RunStatus;
  plannedAttempts: number;
  attempts: ReadonlyArray<Pick<ScoredAttempt, 'outcome'>>;
}): SuiteStatus {
  const n = input.attempts.length;
  if (input.runStatus === 'failed' || n === 0) return 'invalid';
  const infra = input.attempts.filter((a) => a.outcome === 'infra_error').length;
  if (infra / n > INFRA_INVALID_RATE) return 'invalid';
  if (n < input.plannedAttempts * COVERAGE_THRESHOLD) return 'invalid';
  return 'valid';
}

/**
 * U6: the two numbers behind a suite's validity — its share of `infra_error`
 * attempts, and the share of its planned attempts that ran (capped at 1).
 * Both 0 for a suite with no attempt. The channel notice names the cause
 * from these (`renderRunNotice`, report.ts).
 */
export function suiteHealth(input: {
  plannedAttempts: number;
  attempts: ReadonlyArray<Pick<ScoredAttempt, 'outcome'>>;
}): { infraErrorRate: number; coverage: number } {
  const n = input.attempts.length;
  if (n === 0) return { infraErrorRate: 0, coverage: 0 };
  const infra = input.attempts.filter((a) => a.outcome === 'infra_error').length;
  const coverage = input.plannedAttempts > 0 ? Math.min(1, n / input.plannedAttempts) : 1;
  return { infraErrorRate: infra / n, coverage };
}

/** Mean over tasks of `metric(n, c, k)` for k = 1..min n; undefined unless every task has 2+. */
function perKMeans(
  cells: readonly TaskCell[],
  metric: (n: number, c: number, k: number) => number,
): Record<number, number> | undefined {
  const minN = Math.min(...cells.map((t) => t.n));
  if (cells.length === 0 || minN < 2) return undefined;
  const out: Record<number, number> = {};
  for (let k = 1; k <= minN; k++) {
    out[k] = cells.reduce((sum, t) => sum + metric(t.n, t.c, k), 0) / cells.length;
  }
  return out;
}

/**
 * One suite × split score (D9). Percentiles are nearest-rank (`percentile`).
 * With no scored attempt: `tasks: 0`, pass@1 0 and the widest interval
 * `[0, 1]`, so the summary stays valid JSON (NaN would serialise to null).
 */
export function scoreSuite(
  suiteId: string,
  split: EvalSplit | 'all',
  attempts: readonly ScoredAttempt[],
  seed: string,
  meta: Pick<SuiteScore, 'fingerprintKey' | 'status' | 'infraErrorRate' | 'coverage'>,
): SuiteScore {
  const scored = attempts.filter((a) => a.outcome !== 'infra_error');
  const cells = perTaskCells(scored);
  if (cells.length === 0) {
    return {
      suiteId,
      split,
      ...meta,
      tasks: 0,
      attempts: 0,
      pass1: 0,
      ci95: [0, 1],
      costMedianUsd: 0,
      costPerPassUsd: null,
      latencyP50Ms: 0,
      latencyP90Ms: 0,
      tokensMedian: 0,
    };
  }
  const { pass1, ci95 } = pass1WithCi(scored, seed);
  const totalCost = scored.reduce((sum, a) => sum + a.costUsd, 0);
  const passes = scored.filter((a) => a.outcome === 'pass').length;
  const latencies = scored.map((a) => a.latencyMs);
  const at = perKMeans(cells, passAtK);
  const hat = perKMeans(cells, passHatK);
  return {
    suiteId,
    split,
    ...meta,
    tasks: cells.length,
    attempts: scored.length,
    pass1,
    ci95,
    ...(at !== undefined ? { passAtK: at } : {}),
    ...(hat !== undefined ? { passHatK: hat } : {}),
    costMedianUsd: percentile(
      scored.map((a) => a.costUsd),
      50,
    ),
    costPerPassUsd: passes > 0 ? totalCost / passes : null,
    latencyP50Ms: percentile(latencies, 50),
    latencyP90Ms: percentile(latencies, 90),
    tokensMedian: percentile(
      scored.map((a) => a.inputTokens + a.outputTokens),
      50,
    ),
  };
}
