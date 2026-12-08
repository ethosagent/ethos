import type { LandPort } from '@ethosagent/mission-runner';
import type { BeforeToolCallPayload, BeforeToolCallResult, Tool } from '@ethosagent/types';

/** The synthetic session a landing runs in: a goal session by its key shape, so the gate and the tool resolve the goal's mission and box. */
export const LAND_SESSION = /^goal:[^:]+:land$/;

export interface LandCallerDeps {
  /** The mission tools (`missionTools`); `git_push` and `git_merge` are looked up by name per call. */
  tools: () => ReadonlyArray<Pick<Tool, 'name' | 'execute'>>;
  /** The composed grant gate (`runtime.act.gate`): runs BEFORE the tool, exactly as it does for a goal's own turn. */
  gate: (payload: BeforeToolCallPayload) => Promise<BeforeToolCallResult>;
  personalityOf: (missionId: string) => Promise<string | undefined>;
  workingDir: string;
}

/** `code: message` text of a refusal to its code; a tool's own `code` when the text has none. */
const codeOf = (error: string, fallback: string): string => {
  // `merge.ts` and `git.ts` refuse a ledger row as the bare text `ledger_<status>` (no colon).
  const head = /^([a-z][a-z0-9_]*):|^(ledger_[a-z_]+)$/.exec(error);
  return head?.[1] ?? head?.[2] ?? fallback;
};

/**
 * `LandPort['call']` over the composed tools. A landing is a tool call made on a goal's behalf, not a
 * new power: it goes through the same grant gate (`runtime.act.gate`, which refuses `above_level`,
 * out-of-grant remotes and a missing mission) and the same tool (`git_push`, `git_merge`, whose own
 * gates re-check the level, the verified commit and CI). The session is `goal:<goalId>:land`, whose
 * workspace key is the goal's (`deriveWorkspaceKey`), so `git_push` reads the goal's own box.
 * Enforcer of "a landing is never outside the gates": this function never calls a tool without the
 * gate's yes, and never calls any tool but the two named ones; pinned by `mission-land-caller.test.ts`
 * and `mission-think-act-e2e.test.ts`.
 */
export function createLandCaller(deps: LandCallerDeps): LandPort['call'] {
  return async (missionId, goalId, toolName, args) => {
    const tool = deps.tools().find((t) => t.name === toolName);
    if (tool === undefined) return { ok: false, code: 'not_available' };
    const sessionKey = `goal:${goalId}:land`;
    const personalityId = await deps.personalityOf(missionId);
    const gated = await deps.gate({
      sessionId: sessionKey,
      toolCallId: `land-${goalId}-${toolName}`,
      toolName,
      args,
      ...(personalityId !== undefined ? { personalityId } : {}),
    });
    if (gated.error !== undefined) return { ok: false, code: codeOf(gated.error, 'gate_refused') };
    const result = await tool.execute(args, {
      sessionId: sessionKey,
      sessionKey,
      platform: 'mission',
      workingDir: deps.workingDir,
      ...(personalityId !== undefined ? { personalityId } : {}),
      roomAudience: 'private',
      initiator: 'system',
      currentTurn: 0,
      messageCount: 0,
      abortSignal: AbortSignal.timeout(120_000),
      emit: () => {},
      resultBudgetChars: 4_000,
    });
    if (result.ok) return { ok: true };
    const code = codeOf(result.error, result.code);
    // `git_merge` words its refusal "ci_not_green: CI is <state> for <sha>" (merge.ts): the state tells red from waiting.
    const ci = code === 'ci_not_green' ? /CI is ([a-z]+)/.exec(result.error)?.[1] : undefined;
    return { ok: false, code, ...(ci !== undefined ? { detail: ci } : {}) };
  };
}
