import { formatApprovalDenial } from '@ethosagent/surface-kit';
import type { BeforeToolCallPayload, BeforeToolCallResult } from '@ethosagent/types';
import { ALWAYS_HUMAN_TOOLS, isMissionSessionKey } from '@ethosagent/wiring';
import type { ApprovalsService } from './approvals.service';

// `before_tool_call` hook handler used by the web profile. Replaces the
// blunt CLI/TUI guard hook (`createTerminalGuardHook` from `tools-terminal`)
// — instead of returning a hard `{ error }` for dangerous commands, this
// hook consults the user via the SSE approval flow and proceeds based on
// their decision.
//
// The danger predicate and the hardline check are injected so this file stays
// free of any extension imports. See `@ethosagent/wiring`'s
// `createDangerPredicate` for the default rules (hardline commands + always-ask
// list) and `hardlineReason` for the hardline check.

export type DangerReason = string | null;
export type DangerPredicate = (payload: BeforeToolCallPayload) => Promise<DangerReason>;

export interface CreateApprovalHookOptions {
  approvals: ApprovalsService;
  isDangerous: DangerPredicate;
  /**
   * True for a hardline command. `createWebApi` passes
   * `hardlineReason(payload) !== null` from `@ethosagent/wiring`. A hardline
   * call is sent with `hardline: true`, so no lease or stored grant can
   * approve it — only a human, for that one call (`ApprovalsService`).
   * Consulted only for a call `isDangerous` flagged; the default predicate
   * flags every hardline call first.
   */
  isHardline: (payload: BeforeToolCallPayload) => boolean;
  /**
   * Why a flagged call will be refused whatever the human says, or `null` —
   * `createWebApi` passes `notPermittedRefusal(loop)` from `@ethosagent/wiring`
   * (a call outside the personality's allowlist, which
   * `DefaultToolRegistry.executeParallel` refuses). Such a call is refused
   * with that reason and no modal is raised. Absent → every flagged call is
   * asked about. Pinned by `__tests__/services/approval-hook.test.ts`.
   */
  refusedAnyway?: (payload: BeforeToolCallPayload) => string | null;
  /**
   * `apply_remedy` (plan actionable-failures §4.8): the summary and exact command for a remedy id,
   * derived from config (`describeRemedyFix`, `@ethosagent/wiring`) and shown in the modal. `null`
   * means the fix cannot run. Absent -> every `apply_remedy` call is refused: a human is never
   * asked to approve a command they cannot read. Pinned by `__tests__/services/approval-hook.test.ts`.
   */
  describeFix?: (id: string) => { summary: string; command: string } | null;
  /**
   * The session key for a session id (`createWebApi` reads it from the session store). A goal
   * (`goal:<id>:…`) or mission (`mission:…`) session has no one watching its SSE stream, so a
   * flagged call there is refused at once instead of parking the turn on a modal until the
   * approval timeout. Absent → every session is asked. Pinned by
   * `__tests__/services/approval-hook.test.ts` ('unattended goal and mission sessions').
   */
  sessionKeyOf?: (sessionId: string) => Promise<string | undefined>;
}

/** True for a session no human watches: a native goal turn or a mission-owned turn. */
function isUnattendedSessionKey(key: string | undefined): boolean {
  return key !== undefined && (key.startsWith('goal:') || isMissionSessionKey(key));
}

export function createWebApprovalHook(opts: CreateApprovalHookOptions) {
  return async (payload: BeforeToolCallPayload): Promise<Partial<BeforeToolCallResult> | null> => {
    const reason = await opts.isDangerous(payload);
    if (reason === null) return null;

    const refused = opts.refusedAnyway?.(payload);
    if (refused) return { error: refused };

    // Never park a goal/mission turn on a modal nobody sees. A normal tool_result error, so the
    // model can rewrite the call. Wording follows the gateway's unattended gate
    // (`wireUnattendedApprovalGate`, apps/ethos/src/unattended-approval-gate.ts).
    if (isUnattendedSessionKey(await opts.sessionKeyOf?.(payload.sessionId))) {
      return {
        error:
          `refused: this command needs a person's approval (${reason}) and no one is watching this goal. ` +
          'Rewrite it without $(…) or backticks, or write files with the file-write tool.',
      };
    }

    // `apply_remedy`: the modal shows what runs, read from config by id. The id is the only arg.
    let fix: { summary: string; command: string } | undefined;
    if (payload.toolName === 'apply_remedy') {
      const id = (payload.args as { id?: unknown } | null | undefined)?.id;
      const described = typeof id === 'string' ? opts.describeFix?.(id) : null;
      if (!described) {
        return { error: 'apply_remedy refused: no fix is available for that remedy id.' };
      }
      fix = described;
    }

    const decision = await opts.approvals.requestApproval({
      sessionId: payload.sessionId,
      toolCallId: payload.toolCallId,
      toolName: payload.toolName,
      args: payload.args,
      reason,
      // A human-only tool is always hardline: no lease or allowlist entry can approve it.
      ...(ALWAYS_HUMAN_TOOLS.includes(payload.toolName) || opts.isHardline(payload)
        ? { hardline: true }
        : {}),
      ...(fix ? { fix } : {}),
      // A lease binds to the personality running the turn (3b, D3-7).
      ...(payload.personalityId !== undefined ? { personalityId: payload.personalityId } : {}),
    });

    if (decision.decision === 'allow') return null;
    // Relay the SPECIFIC danger reason alongside the decision. `decision.reason`
    // alone is generic ('denied by user', 'approval timed out'), which tells the
    // agent nothing it can act on; the computed reason names what was dangerous.
    return {
      error: formatApprovalDenial({
        reason: decision.reason,
        dangerReason: reason,
        ...(decision.note !== undefined ? { note: decision.note } : {}),
      }),
    };
  };
}
