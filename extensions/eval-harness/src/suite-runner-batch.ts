// Deferred batch grading (plan 02b D7). A batch-graded task's attempt ends
// with an artefact (the SWE-bench patch, D8), not a verdict; `SuiteRunner`
// holds it as a `PendingGrade` and, after the pool, grades every pending
// attempt in one `grade` call. `gradePending` only builds the graded rows:
// `SuiteRunner` records them through the sink (the one attempt writer) before
// it computes status and calls `finishRun`. Pinned by
// `__tests__/suite-runner-batch.test.ts`.

import type { CheckerResult } from './checkers';
import type { LoadedTask } from './suite/loader';
import type { AttemptRow } from './suite-runner';
import { gradedRow } from './suite-runner-rows';

export interface PendingGrade {
  /** The row `attemptRow` built with a placeholder result; grading fills the verdict. */
  row: AttemptRow;
  task: LoadedTask;
  /** What `collect` returned: for SWE-bench, the `git diff` patch text. */
  artefact: string;
  /** A caveat from `collect`, appended to the graded row's detail. */
  note?: string;
}

export interface BatchGrader {
  /** Whether `task` is graded in the post-pool batch instead of by the per-attempt checker. */
  handles(task: LoadedTask): boolean;
  /** The artefact to grade; a `CheckerResult` back is the verdict (infra → the checker retry). */
  collect(
    task: LoadedTask,
    workspaceDir: string,
    signal: AbortSignal,
  ): Promise<{ artefact: string; note?: string } | CheckerResult>;
  /** Grade every item; results are keyed by `row.attemptId`. A missing key counts as infra. */
  grade(items: PendingGrade[], signal: AbortSignal): Promise<Map<string, CheckerResult>>;
}

/** Re-grade batches for ids whose result was infra, after the first batch. */
export const MAX_BATCH_REGRADES = 1;

/** Detail of a pending attempt recorded without a grade because the caller cancelled (O7a). */
export const NOT_GRADED_CANCELLED = 'not graded: run cancelled';

export interface GradedAttempt {
  row: AttemptRow;
  /** Grader spend this grading added to the row, for the run's budget. */
  graderCostUsd: number;
}

function infraResult(detail: string): CheckerResult {
  return { pass: false, score: 0, detail, graderCostUsd: 0, infra: true };
}

async function gradeOnce(
  grader: BatchGrader,
  items: PendingGrade[],
  signal: AbortSignal,
  onError?: (e: unknown) => void,
): Promise<Map<string, CheckerResult>> {
  try {
    return await grader.grade(items, signal);
  } catch (err) {
    // A cancel is not a harness failure; `gradePending` records it as NOT_GRADED_CANCELLED.
    if (signal.aborted) return new Map();
    onError?.(err);
    const detail = `batch grade failed: ${err instanceof Error ? err.message : String(err)}`;
    return new Map(items.map((item) => [item.row.attemptId, infraResult(detail)]));
  }
}

/**
 * Grade `pending` in one batch, then re-grade the infra ids at most
 * `MAX_BATCH_REGRADES` times. A caller abort before grading skips `grade`
 * entirely: every pending attempt comes back `infra_error` with
 * `NOT_GRADED_CANCELLED`, so its paid agent turn is visible. An abort during
 * grading keeps the verdicts the grader returned and records every infra or
 * missing result as `NOT_GRADED_CANCELLED`, not a harness failure (pinned by
 * `suite-runner-batch.test.ts`, 'an abort during grading …'). Returns one row
 * per pending attempt, in input order.
 */
export async function gradePending(
  pending: readonly PendingGrade[],
  grader: BatchGrader,
  signal: AbortSignal,
  onError?: (e: unknown) => void,
): Promise<GradedAttempt[]> {
  const results = new Map<string, CheckerResult>();
  if (signal.aborted) {
    for (const item of pending) results.set(item.row.attemptId, infraResult(NOT_GRADED_CANCELLED));
  } else {
    let batch = [...pending];
    for (let round = 0; round <= MAX_BATCH_REGRADES && batch.length > 0; round++) {
      if (round > 0 && signal.aborted) break;
      const got = await gradeOnce(grader, batch, signal, onError);
      for (const item of batch) {
        const result = got.get(item.row.attemptId);
        // Aborted mid-grade: an infra or missing result is the cancel's doing, a verdict stands.
        if (signal.aborted && (result === undefined || result.infra)) {
          results.set(item.row.attemptId, infraResult(NOT_GRADED_CANCELLED));
          continue;
        }
        results.set(item.row.attemptId, result ?? infraResult('batch grader returned no result'));
      }
      batch = batch.filter((item) => results.get(item.row.attemptId)?.infra === true);
    }
  }
  return pending.map((item) => {
    const result = results.get(item.row.attemptId) ?? infraResult(NOT_GRADED_CANCELLED);
    return { row: gradedRow(item.row, result, item.note), graderCostUsd: result.graderCostUsd };
  });
}
