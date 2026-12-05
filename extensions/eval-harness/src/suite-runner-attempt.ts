import { createHash } from 'node:crypto';
import { addUsage } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
import { answerSuffix, type DryRunToolPlan } from '@ethosagent/types';
import type { CheckerResult, CheckerSpec } from './checkers';
import { collectDryRunPlan } from './dry-run-plan';
import type { LoadedTask } from './suite/loader';
import type { AttemptOutcome, AttemptRow, EvalHome } from './suite-runner';

export interface AttemptExecution {
  row: AttemptRow;
  disposeHome: () => Promise<void>;
  /** The caller's signal aborted before a verdict: not recorded (a resume re-runs it). */
  cancelled?: boolean;
  /** Collected for the post-pool batch grade (plan 02b D7): `row` is pending, not recorded yet. */
  artefact?: string;
  /** `collect`'s caveat for the graded row. */
  note?: string;
}

export const INFRA_BACKOFF_MS = [5_000, 30_000] as const;
export const MAX_INFRA_RETRIES = 2;

/**
 * `error` event codes that are provider/stream/config failures, not the
 * agent's: llm_error and streaming_timeout (stream-step.ts), model_unresolved
 * (turn-setup.ts). They become `infra_error` and are retried (D10).
 */
export const INFRA_ERROR_CODES: ReadonlySet<string> = new Set([
  'llm_error',
  'streaming_timeout',
  'model_unresolved',
]);

export function attemptKey(taskId: string, attempt: number): string {
  return `${taskId}\0${attempt}`;
}

/** Preimage: `runSeed` NUL `taskId` NUL decimal `attempt` (see D6 / task C4). */
export function attemptSeedUint32(runSeed: string, taskId: string, attempt: number): number {
  return createHash('sha256')
    .update(runSeed)
    .update('\0')
    .update(taskId)
    .update('\0')
    .update(String(attempt))
    .digest()
    .readUInt32BE(0);
}

export function mergeAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal {
  if (a && b) return AbortSignal.any([a, b]);
  if (a) return a;
  if (b) return b;
  return new AbortController().signal;
}

export function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  return err instanceof Error && err.name === 'AbortError';
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

export const neverAbortedPool = new AbortController().signal;

export const noopDisposeHome = async (): Promise<void> => {};

export async function sleepOrAbort(signal: AbortSignal, ms: number): Promise<boolean> {
  if (signal.aborted) return false;
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      cleanup();
      clearTimeout(timer);
      resolve(false);
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(!signal.aborted);
    }, ms);
    signal.addEventListener('abort', onAbort);
  });
}

/** Whether grading with `spec` calls the paid rubric judge. */
export function callsJudge(spec: CheckerSpec): boolean {
  return spec.kind === 'rubric' || (spec.all ?? []).some(callsJudge);
}

/** Sleep the D10 backoff before infra retry `retryIndex`; false when the caller aborted. */
export async function infraBackoff(signal: AbortSignal, retryIndex: number): Promise<boolean> {
  const ms = INFRA_BACKOFF_MS[retryIndex];
  return ms === undefined ? true : sleepOrAbort(signal, ms);
}

export interface TurnCollect {
  text: string;
  toolCalls: number;
  usage: ReturnType<typeof addUsage> | null;
  escalations: number;
  events: AgentEvent[];
  outcome?: AttemptOutcome;
  /** Why `outcome` was set when no checker ran (provider error, setup failure). */
  outcomeDetail?: string;
}

export async function drainTurn(
  loop: AgentLoop,
  prompt: string,
  runOpts: RunOptions,
  collect: TurnCollect,
  budget: LoadedTask['manifest']['budget'],
  attemptAbort: AbortController,
): Promise<void> {
  try {
    // audience: private-by-design (synthetic eval tasks)
    for await (const event of loop.run(prompt, runOpts)) {
      collect.events.push(event);
      switch (event.type) {
        case 'text_delta':
          collect.text += event.text;
          break;
        case 'done':
          collect.text += answerSuffix(collect.text, event.text);
          break;
        case 'usage': {
          collect.usage = addUsage(collect.usage, event);
          const cost = collect.usage.estimated_cost_usd;
          if (cost > budget.maxCostUsd) {
            attemptAbort.abort();
            collect.outcome = 'budget_exceeded';
          }
          break;
        }
        case 'tool_end':
          collect.toolCalls += 1;
          if (collect.toolCalls > budget.maxToolCalls) {
            attemptAbort.abort();
            collect.outcome = 'budget_exceeded';
          }
          break;
        case 'tier_escalation':
          collect.escalations += 1;
          break;
        case 'error':
          if (INFRA_ERROR_CODES.has(event.code) && collect.outcome === undefined) {
            collect.outcome = 'infra_error';
            collect.outcomeDetail = `${event.code}: ${event.error}`;
          }
          break;
        default:
          break;
      }
    }
  } catch (err) {
    if (isAbortError(err) || runOpts.abortSignal?.aborted === true) {
      return;
    }
    // Keep an earlier verdict (budget_exceeded, infra_error).
    if (collect.outcome === undefined) {
      collect.outcome = 'agent_error';
    }
    throw err;
  }
}

/** What one agent phase leaves for the checker. */
export interface AgentPhase {
  started: number;
  seed: number;
  home: EvalHome | undefined;
  collect: TurnCollect;
  callerSignal: AbortSignal;
  /** `callerSignal` merged with the attempt's own timeout/budget abort. */
  attemptSignal: AbortSignal;
}

export interface CheckPhase {
  result: CheckerResult;
  /** The checker returned before the caller aborted. */
  ran: boolean;
  /** A batch-graded task's collected artefact; `result` is then a placeholder (D7). */
  artefact?: string;
  note?: string;
}

/** Usage summed over every try of one attempt: what the run was charged for it. */
export interface ChargedUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  graderCostUsd: number;
}

export const NO_CHECK: CheckPhase = {
  result: { pass: false, score: 0, detail: 'checker did not run', graderCostUsd: 0, infra: false },
  ran: false,
};

export function toolCallsFromEvents(events: AgentEvent[]): Array<{ name: string; ok: boolean }> {
  const plan: DryRunToolPlan[] = collectDryRunPlan(events);
  if (plan.length > 0) {
    return plan.map((call) => ({ name: call.toolName, ok: true }));
  }
  const calls: Array<{ name: string; ok: boolean }> = [];
  for (const event of events) {
    if (event.type === 'tool_end') {
      calls.push({ name: event.toolName, ok: event.ok });
    }
  }
  return calls;
}
