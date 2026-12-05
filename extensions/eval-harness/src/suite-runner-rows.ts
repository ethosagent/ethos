// Attempt row builders for `SuiteRunner` (suite-runner.ts): the one mapping
// from an agent phase plus a checker result to the row the sink records.

import type { AttemptOutcome, AttemptRow, ResolvedAttempt, ResolvedRunSpec } from './suite-runner';
import {
  type AgentPhase,
  attemptSeedUint32,
  type ChargedUsage,
  type CheckPhase,
} from './suite-runner-attempt';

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

  let outcome: AttemptOutcome;
  if (collect.outcome !== undefined && collect.outcome !== 'pass' && collect.outcome !== 'fail') {
    outcome = collect.outcome;
  } else if (checkerResult.infra) {
    outcome = 'infra_error';
  } else if (checkerResult.pass) {
    outcome = 'pass';
  } else {
    outcome = 'fail';
  }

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
