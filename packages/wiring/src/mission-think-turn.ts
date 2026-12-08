import type { AgentLoop } from '@ethosagent/core';
import type { MissionBudget } from '@ethosagent/mission-runner';
import type { MissionActor, MissionStoreNoUpdate } from '@ethosagent/types';
import { outsideTickLock, tickLockState } from './mission-tick-lock';

/** What a Think turn holds against the mission's budget before its model call (owner decision 7). */
export const THINK_HOLD_USD = 0.5;
/** A think hold that is never settled stops counting after this long. */
const THINK_HOLD_TTL_MS = 30 * 60_000;

export type ThinkTurnKind = 'plan' | 'premortem';

export interface MissionThinkTurnDeps {
  loop: Pick<AgentLoop, 'run'>;
  /** Every tool the loop can run when a turn starts (built-ins, plugins and MCP); read at each turn. */
  registeredTools: () => readonly string[];
  budget: Pick<MissionBudget, 'reserve' | 'settle' | 'release'>;
  store: Pick<MissionStoreNoUpdate, 'listReservations'>;
  /** The per-turn timeout; default 120 s. */
  timeoutMs?: number;
}

export interface ThinkTurnInput {
  missionId: string;
  personalityId: string;
  kind: ThinkTurnKind;
  versionId: string;
  /** The user message: the prompt, with the charter text fenced as data. */
  text: string;
}

/** Any fenced block, whatever its info string (a model may tag its JSON `typescript` or nothing). */
const FENCED_BLOCK = /```[^\n]*\r?\n([\s\S]*?)```/g;

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * A model answer is the parsed value of the FIRST fenced block (any language tag, or none) whose body
 * parses as JSON; failing that, the whole trimmed text as JSON; anything else is `undefined`. The
 * value is still validated by the caller's zod schema (`mission-think-turn.test.ts`, "firstJsonBlock").
 */
export function firstJsonBlock(text: string): unknown {
  for (const m of text.matchAll(FENCED_BLOCK)) {
    const v = tryParse(m[1] ?? '');
    if (v !== undefined) return v;
  }
  return tryParse(text.trim());
}

/**
 * One Think turn: a plain `loop.run` on the owning personality with NO tools, like the report turn
 * (`createMissionReportTurn`), so its SOUL.md and static prefix are the system prompt unchanged and
 * the mission's charter text arrives only in the user message, fenced as data by the caller.
 *
 * - Hold: before the call `MissionBudget.reserve` holds `THINK_HOLD_USD` (id `think-<mission>-<kind>-
 *   <version>-<n>`, n counted from the reservations already written), settled with the turn's summed
 *   `usage.estimatedCostUsd`. The hold is reserved BEFORE the call and the turn's actual cost is
 *   settled, so a turn can cost more than the hold (recorded as `budget_overspent`); LIMITATION: no
 *   per-turn cost cap exists on `loop.run`, so nothing stops a turn at the hold. A turn that throws
 *   settles what it cost, or releases the hold when it cost nothing. A refused hold throws
 *   `think_budget_<code>` and NO model call is made (`mission-think-turn.test.ts`).
 * - Usage: this module never records usage. The loop's own meter (`usageMeter`) is the single owner
 *   of the ledger row (`usage-no-double-count.test.ts`); the `usage` events are summed only to settle
 *   the hold.
 * - Audience and tools: `roomAudience: 'private'` is passed on every call (`audience-census.test.ts`);
 *   `toolsetOverride: []` plus `toolsetExclude` of every registered tool offers none, `skipMemoryPrefetch`
 *   keeps personality memory out of the prompt (MSN-002). A `tool_start` event fails the turn closed.
 * - The iterator is drained to exhaustion; the first fenced JSON block is the answer, returned as
 *   `unknown` for the caller's zod parse, never trusted here.
 * Session key: `mission:<id>:think:<kind>:<version>:a<n>`; `mission:` keys feed no learner
 * (`mission-report-turn.test.ts`, "report sessions feed no learner").
 */
export function createMissionThinkTurn(deps: MissionThinkTurnDeps) {
  return async (input: ThinkTurnInput): Promise<unknown> => {
    // A lost, ended or abandoned tick writes nothing: no hold row, no model call.
    if (tickLockState.lost()) throw new Error('missions_lock_lost');
    const base = `think-${input.missionId}-${input.kind}-${input.versionId}-`;
    const n =
      deps.store.listReservations(input.missionId).filter((r) => r.id.startsWith(base)).length + 1;
    const holdId = `${base}${n}`;
    const actor = `mission:${input.missionId}` as MissionActor;
    const held = await deps.budget.reserve({
      missionId: input.missionId,
      actor,
      usd: THINK_HOLD_USD,
      ttlMs: THINK_HOLD_TTL_MS,
      id: holdId,
    });
    if (!held.ok) throw new Error(`think_budget_${held.code}`);
    const r = await drainTurn(deps, {
      text: input.text,
      personalityId: input.personalityId,
      sessionKey: `mission:${input.missionId}:think:${input.kind}:${input.versionId}:a${n}`,
    });
    if (r.thrown !== undefined) {
      // Money already spent is settled (it may exceed the hold); a turn that cost nothing releases it.
      // Without the lock (it could not be taken again) nothing is written: the hold expires on its TTL.
      if (!tickLockState.lost()) {
        if (r.cost > 0) deps.budget.settle(holdId, r.cost, actor);
        else deps.budget.release(holdId, actor);
      }
      throw r.thrown;
    }
    deps.budget.settle(holdId, r.cost, actor);
    if (r.failed !== null) throw new Error(r.failed);
    return firstJsonBlock(r.text);
  };
}

export type MissionThinkTurn = ReturnType<typeof createMissionThinkTurn>;

/**
 * One tool-less turn, drained to exhaustion with the tick's write lock given back (`outsideTickLock`): the
 * same run options as the Think turn above (private audience, no tools, no memory prefetch, no host project
 * context). A throw is returned in `thrown` with what the turn cost until then, so the caller settles.
 */
async function drainTurn(
  deps: Pick<MissionThinkTurnDeps, 'loop' | 'registeredTools' | 'timeoutMs'>,
  input: { text: string; personalityId: string; sessionKey: string },
): Promise<{ text: string; cost: number; failed: string | null; thrown?: unknown }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deps.timeoutMs ?? 120_000);
  timer.unref?.();
  let text = '';
  let cost = 0;
  let failed: string | null = null;
  try {
    // The model call runs with the tick's write lock given back (`outsideTickLock`); the caller's hold
    // and settle are store writes and run under it.
    await outsideTickLock(async () => {
      for await (const e of deps.loop.run(input.text, {
        sessionKey: input.sessionKey,
        roomAudience: 'private',
        initiator: 'system',
        personalityId: input.personalityId,
        abortSignal: abort.signal,
        // MSN-002: no personality memory in a mission turn's prompt.
        skipMemoryPrefetch: true,
        // No AGENTS.md / CLAUDE.md from the host's cwd: the mission's repo is not it
        // (`mission-no-host-context.test.ts`; `RunOptions.skipProjectContext`).
        skipProjectContext: true,
        toolsetOverride: [],
        toolsetExclude: [...deps.registeredTools()],
      })) {
        if (e.type === 'text_delta') text += e.text;
        else if (e.type === 'usage') cost += e.estimatedCostUsd;
        else if (e.type === 'tool_start') failed = 'think_tool_called';
        else if (e.type === 'error') failed ??= `think_${e.code}`;
        else if (e.type === 'done' && e.text !== '') text = e.text;
      }
    });
  } catch (thrown) {
    return { text, cost, failed, thrown };
  } finally {
    clearTimeout(timer);
  }
  return { text, cost, failed };
}

export interface DiagnoseTurnInput {
  missionId: string;
  personalityId: string;
  itemId: string;
  goalId: string;
  /** The user message (`diagnosePrompt`): the item and its evidence fenced as data. */
  text: string;
}

/**
 * The model behind a failed item's diagnosis fallback (plan D2, `DiagnosePort`): one tool-less turn like the
 * Think turn (`drainTurn`), but it holds NO budget itself: `modelDiagnosis` (mission-runner,
 * act/diagnose-model.ts) reserved `DIAGNOSE_RESERVE_USD` before the call and settles with `costUsd`. It never
 * throws for a failed turn: a model error, a tool call or a throw is `answer: undefined` with what it cost, so
 * the caller settles and keeps the rule's `unknown`; only a lost tick lock throws (`missions_lock_lost`), and
 * then the caller writes nothing. Session key `mission:<id>:think:diagnose:<item>:<goal>`.
 */
export function createMissionDiagnoseTurn(
  deps: Pick<MissionThinkTurnDeps, 'loop' | 'registeredTools' | 'timeoutMs'>,
) {
  return async (input: DiagnoseTurnInput): Promise<{ answer: unknown; costUsd: number }> => {
    if (tickLockState.lost()) throw new Error('missions_lock_lost');
    const r = await drainTurn(deps, {
      text: input.text,
      personalityId: input.personalityId,
      sessionKey: `mission:${input.missionId}:think:diagnose:${input.itemId}:${input.goalId}`,
    });
    if (tickLockState.lost()) throw new Error('missions_lock_lost');
    const ok = r.thrown === undefined && r.failed === null;
    return { answer: ok ? firstJsonBlock(r.text) : undefined, costUsd: r.cost };
  };
}
