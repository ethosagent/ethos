// Attempt row builders for `SuiteRunner` (suite-runner.ts): the one mapping
// from an agent phase plus a checker result to the row the sink records.

import type { CheckerResult } from './checkers';
import type { AttemptOutcome, AttemptRow, ResolvedAttempt, ResolvedRunSpec } from './suite-runner';
import {
  type AgentPhase,
  attemptSeedUint32,
  type ChargedUsage,
  type CheckPhase,
} from './suite-runner-attempt';

/** An agent phase's own outcome wins; otherwise the checker's verdict decides. */
function outcomeOf(
  agentOutcome: AttemptOutcome | undefined,
  result: CheckerResult,
): AttemptOutcome {
  if (agentOutcome !== undefined && agentOutcome !== 'pass' && agentOutcome !== 'fail') {
    return agentOutcome;
  }
  if (result.infra) return 'infra_error';
  return result.pass ? 'pass' : 'fail';
}

/**
 * A pending row (built by `attemptRow` with a placeholder result) with its
 * batch verdict (plan 02b D7): the same outcome mapping as `attemptRow`. Only
 * attempts whose agent phase ended normally are pending, so the verdict decides.
 */
export function gradedRow(pending: AttemptRow, result: CheckerResult, note?: string): AttemptRow {
  return {
    ...pending,
    outcome: outcomeOf(undefined, result),
    score: result.score,
    graderCostUsd: pending.graderCostUsd + result.graderCostUsd,
    checkerDetail: note === undefined ? result.detail : `${result.detail} (${note})`,
  };
}

/** The row for an attempt whose worker threw before it produced a row of its own. */
export function errorAttemptRow(
  spec: ResolvedRunSpec,
  work: ResolvedAttempt,
  err: unknown,
  now: () => number,
): AttemptRow {
  const task = work.task;
  const detail = err instanceof Error ? err.message : String(err);
  return {
    attemptId: work.attemptId,
    runId: spec.runId,
    suiteId: work.suiteId,
    taskId: task.manifest.id,
    split: task.split,
    source: task.manifest.source.kind,
    attempt: work.attempt,
    outcome: 'agent_error',
    score: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    graderCostUsd: 0,
    latencyMs: 0,
    toolCalls: 0,
    infraRetries: 0,
    escalations: 0,
    seed: attemptSeedUint32(spec.runSeed, task.manifest.id, work.attempt),
    checkerDetail: detail,
    createdAt: now(),
  };
}

export function attemptRow(
  spec: ResolvedRunSpec,
  work: ResolvedAttempt,
  agent: AgentPhase,
  check: CheckPhase,
  charged: ChargedUsage,
  now: () => number,
): { row: AttemptRow; cancelled: boolean } {
  const task = work.task;
  const { collect } = agent;
  const checkerResult = check.result;
  const cancelled = collect.outcome === undefined && agent.callerSignal.aborted && !check.ran;

  const outcome = outcomeOf(collect.outcome, checkerResult);

  const row: AttemptRow = {
    attemptId: work.attemptId,
    runId: spec.runId,
    suiteId: work.suiteId,
    taskId: task.manifest.id,
    split: task.split,
    source: task.manifest.source.kind,
    attempt: work.attempt,
    outcome,
    score: checkerResult.score,
    inputTokens: charged.inputTokens,
    outputTokens: charged.outputTokens,
    costUsd: charged.costUsd,
    graderCostUsd: charged.graderCostUsd,
    latencyMs: Math.max(0, now() - agent.started),
    toolCalls: collect.toolCalls,
    infraRetries: 0,
    escalations: collect.escalations,
    seed: agent.seed,
    checkerDetail: collect.outcomeDetail ?? checkerResult.detail,
    finalText: collect.text,
    createdAt: now(),
  };
  return { row, cancelled };
}
