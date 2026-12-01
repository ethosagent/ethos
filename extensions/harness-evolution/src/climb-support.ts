// Pure helpers of the climb loop (generation.ts): scoring means, task narrowing, op redaction,
// the one-line outcome the mutator is shown, and the stored train report.

import type { ClimbSummary } from './climb-types';
import { assertNever } from './manifest';
import type { TrainReport, TrainTask } from './mutator-input';
import type { SQLiteEvolutionArchive } from './store';
import type { EvalSuiteRef, EvalTaskRef, MutationOp, VariantStatus } from './types';

export function mean(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Median, or null for no values. Callers that want a number choose their own fallback (`?? 0`). */
export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? (s[mid] ?? null) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

/** A run summary before anything ran. `stopReason` stays 'error' until a path sets it (generation.ts). */
export function emptySummary(personalityId: string, seed: number): ClimbSummary {
  return {
    runId: '',
    seed,
    personalityId,
    epoch: 0,
    rootId: '',
    contextHash: '',
    suiteVersion: '',
    trainTasks: 0,
    rootAlpha: 0,
    bestId: '',
    bestAlpha: 0,
    generations: [],
    stopReason: 'error',
    costUsd: 0,
    mutatorCostUsd: 0,
    heldout: null,
    contenders: [],
    reanchored: [],
  };
}

export function isTrain(t: EvalTaskRef): t is TrainTask {
  return t.split === 'train';
}

export function redactOp(op: MutationOp, redact: (s: string) => string): MutationOp {
  const rationale = redact(op.rationale);
  switch (op.kind) {
    case 'expression.rewrite':
      return { ...op, text: redact(op.text), rationale };
    case 'skill.rewrite':
    case 'skill.create':
      return { ...op, content: redact(op.content), rationale };
    case 'config.set':
      return { ...op, value: redact(op.value), rationale };
    case 'toolset.remove':
    case 'toolset.restore':
    case 'skill.remove':
      return { ...op, rationale };
    default:
      return assertNever(op);
  }
}

export function renderOutcome(r: {
  status: VariantStatus;
  reason: string | null;
  delta: number | null;
}): string {
  if (r.status === 'admitted' && r.delta !== null) {
    return `admitted (${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(2)})`;
  }
  return r.reason ? `${r.status} (${r.reason})` : r.status;
}

/** A train report rebuilt from archived rows: scores and feedback only (responses are not stored). */
export function storedReport(
  archive: SQLiteEvolutionArchive,
  variantId: string,
  ctx: string,
  suite: EvalSuiteRef,
): TrainReport {
  const row = archive.latestEvaluation(variantId, ctx, 'train');
  return {
    suite,
    split: 'train',
    scores: (row?.scores ?? []).map((s) => ({
      taskId: s.taskId,
      score: s.score,
      passed: s.passed,
      method: s.method,
      verified: s.verified,
      feedback: s.feedback,
      response: '',
      toolCalls: [],
      costUsd: s.costUsd,
      error: null,
      flags: [...s.flags],
    })),
    totalCostUsd: row?.costUsd ?? 0,
    stoppedBy: 'complete',
  };
}
