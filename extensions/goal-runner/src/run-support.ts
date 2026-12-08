// Small pure helpers of the attempt loop: transient-error classification, the stop cause, the steer queue.
//
// Split out of index.ts to hold the source-size gate; the code is unchanged.
import type { SteerSink, Verdict } from '@ethosagent/types';
import { type GoalVerifyResult, SHA } from './verifier-port';

/** Consecutive same-tool failures before the run is treated as a compounding
 *  failure. Mirrors `compoundingErrorRule`'s default threshold in
 *  packages/safety/watcher — this runner-level streak catches failure loops
 *  the loop-level guards miss (e.g. a tool that keeps erroring cheaply). */
export const COMPOUNDING_FAILURE_THRESHOLD = 3;

/** A mid-run stop that must be recovered from (or fail the goal) instead of
 *  letting the judge score truncated output as if the attempt finished clean.
 *  `budget` / `watcher` come from structured `halt` AgentEvents; `failure-streak`
 *  is the runner's own consecutive-tool-failure tracking on `tool_end`. */
export interface StopCause {
  kind: 'budget' | 'watcher' | 'failure-streak';
  tool: string;
  count: number;
  reason: string;
}

/**
 * Update the per-tool failure streaks for one `tool_end` (a success breaks the tool's streak) and return
 * the stop cause when this failure makes `COMPOUNDING_FAILURE_THRESHOLD` in a row and none is set yet.
 */
export function trackToolEnd(
  streaks: Map<string, number>,
  event: { toolName: string; ok: boolean },
  stopCause: StopCause | null,
): StopCause | null {
  if (event.ok !== false) {
    streaks.delete(event.toolName);
    return stopCause;
  }
  const count = (streaks.get(event.toolName) ?? 0) + 1;
  streaks.set(event.toolName, count);
  if (stopCause || count < COMPOUNDING_FAILURE_THRESHOLD) return stopCause;
  return {
    kind: 'failure-streak',
    tool: event.toolName,
    count,
    reason: `${event.toolName} failed ${count} times in a row`,
  };
}

/** Error codes/messages treated as transient: the attempt is retried in place
 *  with backoff instead of terminally failing the goal. Covers rate limits
 *  (429/rate_limit), provider overload (529/overloaded), timeouts (including
 *  the loop's `streaming_timeout` code), and network-level failures. */
export const TRANSIENT_ERROR_RE =
  /rate[ _-]?limit|\b429\b|overloaded|timed?[ _-]?out|timeout|econnreset|etimedout|econnrefused|enotfound|fetch failed|socket hang up|network|\b(?:500|502|503|504|529)\b/i;

/** Backoff schedule for transient-error retries — max 3 retries per attempt. */
export const TRANSIENT_RETRY_DELAYS_MS = [2_000, 8_000, 20_000];

/** Resolves once `signal` aborts (at once if it already has). */
export function abortedPromise(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** A Responses API failure the provider reported mid-stream (`response.failed` / `error` SSE
 *  events, extensions/llm-codex/src/transport.ts). AgentLoop folds every provider throw into
 *  `{ code: 'llm_error' }`, so the vendor code survives only inside the message as `(code)`. */
const STREAM_FAILURE_RE = /\b(?:stream error|response failed)(?: \(([^)]*)\))?:/i;

/** Vendor codes that mean the provider's side broke; anything else with a code is the request's fault. */
const SERVER_SIDE_CODES = new Set(['server_error', 'internal_error', 'internal', 'unavailable']);

/**
 * Transient iff the stream failure carries no vendor code (`stream error: no detail`), a code in
 * `SERVER_SIDE_CODES`, or a code `TRANSIENT_ERROR_RE` already treats as transient (rate limits).
 * Any other code (invalid_request_error, context_length_exceeded, insufficient_quota, ...) is not,
 * whatever its detail text says. Applied only when the event's `code` is `llm_error` (checked in
 * `isTransientError`); any other code falls through to the regex logic. Pinned by
 * `__tests__/transient-classification.test.ts`.
 */
function streamFailureTransient(error: string): boolean | undefined {
  // A stream cut off before `response.completed` (transport.ts) carries no vendor code.
  if (/stream ended without response\.completed/i.test(error)) return true;
  const m = STREAM_FAILURE_RE.exec(error);
  if (!m) return undefined;
  const vendorCode = m[1]?.trim().toLowerCase();
  if (!vendorCode) return true;
  return SERVER_SIDE_CODES.has(vendorCode) || TRANSIENT_ERROR_RE.test(vendorCode);
}

export function isTransientError(error: string, code: string): boolean {
  // Aborts are deliberate; watcher terminations are safety decisions. Never retry.
  if (code === 'aborted' || code.startsWith('watcher_')) return false;
  // Only an `llm_error` carries a provider stream failure; the same words under another code
  // (context_overflow, ...) are not the provider's transient fault.
  if (code === 'llm_error') {
    const stream = streamFailureTransient(error);
    if (stream !== undefined) return stream;
  }
  return TRANSIENT_ERROR_RE.test(code) || TRANSIENT_ERROR_RE.test(error);
}

/** Minimal in-memory SteerSink — an array-backed FIFO queue. */
export class ArraySteerSink implements SteerSink {
  private queue: string[] = [];

  push(text: string): boolean {
    this.queue.push(text);
    return true;
  }

  drain(): string[] {
    return this.queue.splice(0, this.queue.length);
  }

  depth(): number {
    return this.queue.length;
  }
}

/** Journey marker (a `turn_text` event) shown when a mid-run stop is recovered from. */
export function recoveryJourneyText(stop: StopCause, recoveryCount: number, max: number): string {
  const what =
    stop.kind === 'budget'
      ? `hit a tool-call budget (${stop.reason})`
      : `detected a loop on \`${stop.tool}\``;
  return `↻ Recovering: ${what}, reflecting and trying a different approach (recovery ${recoveryCount}/${max})`;
}

/** The continuation message that asks the agent to change approach after a stop. */
export function recoveryReflection(stop: StopCause, lastToolError: string): string {
  const { kind, tool, count, reason } = stop;
  const loopDesc =
    kind === 'failure-streak'
      ? `you called \`${tool}\` ${count} times and it kept failing with: ${lastToolError || 'repeated failures'}`
      : reason;
  return kind === 'budget'
    ? `⚠ You hit a tool-call budget mid-run: ${reason}. The turn was stopped ` +
        `before you finished. Work more efficiently: batch related work into fewer ` +
        `calls, vary your tool calls instead of repeating them, and avoid re-doing ` +
        `work you already completed. Continue toward the goal from where you left off.`
    : `⚠ You are stuck in a loop: ${loopDesc}. STOP repeating that exact ` +
        `call. Step back and reason explicitly: what is actually going wrong, and why? Then ` +
        `take a genuinely DIFFERENT approach — a different tool, different parameters, or a ` +
        `revised plan. If a sub-goal is impossible, work around it and continue toward the ` +
        `overall goal. Do not give up.`;
}

/** The terminal error text when recovery attempts are used up. */
export function recoveryExhaustedText(stop: StopCause, recoveryCount: number): string {
  return stop.kind === 'budget'
    ? `Stuck: couldn't recover after ${recoveryCount} recovery attempts — kept hitting tool-call budgets (${stop.reason})`
    : `Stuck: couldn't recover after ${recoveryCount} recovery attempts — ${stop.tool} kept failing`;
}

/**
 * Splits a verifier result into what the run acts on (`decision`, `reviewReason`, `level`, `verifiedSha`) and the
 * `verdict` the attempt stores. The stamps (`checkedSha`) and the sandbox flag (`checkedSandboxed`) go to
 * `verify_done` (`verifyDonePayload`), never into the stored verdict (pinned by review-accept-sha.test.ts).
 */
export function splitResult(r: GoalVerifyResult): {
  decision: GoalVerifyResult['decision'];
  reviewReason: GoalVerifyResult['reviewReason'];
  level: GoalVerifyResult['level'];
  verifiedSha: GoalVerifyResult['verifiedSha'];
  verdict: Verdict;
} {
  const {
    decision,
    reviewReason,
    level,
    verifiedSha,
    checkedSha: _checked,
    checkedSandboxed: _sandboxed,
    ...verdict
  } = r;
  return { decision, reviewReason, level, verifiedSha, verdict };
}

/**
 * The `verify_done` event payload. `sha` is the checked commit (`checkedSha`) when it is well formed, for every
 * decision, so a later person's accept of the attempt can stamp it (`finishReview`). Pinned by
 * review-accept-sha.test.ts ("verify_done carries the checked sha ...").
 */
export function verifyDonePayload(
  attemptN: number,
  lockSha256: string,
  r: GoalVerifyResult,
): Record<string, unknown> {
  return {
    attemptN,
    decision: r.decision,
    score: r.score,
    lockSha256,
    ...(r.level === undefined ? {} : { level: r.level }),
    ...(r.reviewReason === undefined ? {} : { reason: r.reviewReason }),
    ...(r.checkedSha !== undefined && SHA.test(r.checkedSha) ? { sha: r.checkedSha } : {}),
    ...(r.checkedSandboxed === undefined ? {} : { sandboxed: r.checkedSandboxed }),
  };
}
