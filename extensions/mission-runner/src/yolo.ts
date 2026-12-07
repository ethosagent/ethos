import type {
  BeforeToolCallPayload,
  Constitution,
  MissionEvent,
  MissionGateClass,
} from '@ethosagent/types';
import { type DecideMissionCallDeps, decideMissionCall } from './act/grant-gate';
import type { GuardResult } from './act/guard';
import type { MissionAudit } from './tell/audit';

/**
 * The answer to a call the danger predicate would otherwise ASK a human about. Structurally the
 * same as `MissionAskVerdict` in `packages/wiring/src/danger-predicate.ts` (an extension never
 * imports wiring); `composeMissions` binds `MissionAutoDecider.answer` to that seam in Task 2.5.
 * The predicate prefixes a refusal with `out of mission grant: `.
 */
export type MissionAskAnswer =
  | { verdict: 'allow' }
  | { verdict: 'refuse'; why: string }
  | { verdict: 'pass' };

export interface MissionAutoDeciderDeps extends DecideMissionCallDeps {
  audit: Pick<MissionAudit, 'append'>;
  /** Read per call, so turning `missions.allowYolo` off takes effect on the next call. */
  constitution: () => Promise<Constitution>;
}

export interface AutoDecision {
  missionId: string;
  tool: string;
  class?: MissionGateClass;
  target?: string;
  verdict: 'allow' | 'refuse';
  /** The danger reason (or reviewer reason) the call was asked with. */
  reasoning: string;
  alternatives: readonly string[];
  /** The refusal code, for a `refuse`. */
  code?: string;
}

const ALTERNATIVES = ['refuse the call', 'ask the owner'] as const;

/**
 * Decides, without a person, the calls a mission's approval path would ask about (plan D11).
 *
 * `answer` is the `missionAsk` implementation. It reuses `decideMissionCall` (guard, tool meta,
 * `grantCovers`) so the grant gate and this decider can never disagree. Per mode:
 * - `yolo` (the mission's mode AND constitution `missions.allowYolo`): in grant, `allow`; out of
 *   grant, `refuse` with the code. Both are logged as a `decision` event with actor `mission:auto`
 *   (reasoning and alternatives). It never waits. An allow whose decision cannot be recorded is a
 *   refusal (`decision_not_recorded`); a refusal stays a refusal when its log write fails.
 * - `standard`, or `yolo` while `allowYolo` is off: `allow` only for a call in a class the level
 *   grants and the grant covers (the grant is the owner's signed approval of that class), `refuse`
 *   out of grant, and `pass` for everything else (sandbox-local calls with no class), so the
 *   existing ask path runs. Nothing is written and nothing is ever logged as `mission:auto`.
 * - a session that is not a mission's: `pass`.
 *
 * What never reaches it: a hardline command, a command substitution, a smart-reviewer deny and a
 * personality deny rule. Enforcers: `createDangerPredicate` (packages/wiring/src/danger-predicate.ts,
 * consult points) and `enforceBeforeToolCall` (packages/core/src/agent-loop/stages/per-call-enforcement.ts).
 * Pinned from this side by `__tests__/mission-hardline-absolute.test.ts` and
 * `__tests__/mission-yolo-deny-rule.test.ts`; the decision log by `__tests__/yolo-decision-log.test.ts`.
 * A throw from the guard propagates; the predicate turns it into a refusal (fail closed).
 */
export class MissionAutoDecider {
  readonly #deps: MissionAutoDeciderDeps;

  constructor(deps: MissionAutoDeciderDeps) {
    this.#deps = deps;
  }

  /** An arrow property so it can be handed to `createDangerPredicate({ missionAsk })` unbound. */
  readonly answer = async (
    payload: BeforeToolCallPayload,
    reason: string,
  ): Promise<MissionAskAnswer> => {
    let seen: GuardResult | undefined;
    const guard = {
      check: async (id: string) => {
        seen = await this.#deps.guard.check(id);
        return seen;
      },
    };
    const decision = await decideMissionCall(
      { ...this.#deps, guard },
      { sessionId: payload.sessionId, toolName: payload.toolName, args: payload.args },
    );
    if (decision.verdict === 'pass') return { verdict: 'pass' };
    const yolo =
      seen?.ok === true &&
      seen.mission.mode === 'yolo' &&
      (await this.#deps.constitution()).missions?.allowYolo === true;
    const meta = {
      ...(decision.class !== undefined ? { class: decision.class } : {}),
      ...(decision.target !== undefined ? { target: decision.target } : {}),
    };
    const base = {
      missionId: decision.missionId,
      tool: payload.toolName,
      reasoning: reason,
      alternatives: ALTERNATIVES,
      ...meta,
    };
    if (decision.verdict === 'refuse') {
      if (yolo) {
        try {
          this.decide({ ...base, verdict: 'refuse', code: decision.code });
        } catch {
          // Refused either way; the grant gate has its own `tool_blocked` record of this call.
        }
      }
      return { verdict: 'refuse', why: decision.code };
    }
    if (yolo) {
      try {
        this.decide({ ...base, verdict: 'allow' });
      } catch {
        return { verdict: 'refuse', why: 'decision_not_recorded' };
      }
      return { verdict: 'allow' };
    }
    return decision.class !== undefined ? { verdict: 'allow' } : { verdict: 'pass' };
  };

  /** Appends one `decision` event, actor `mission:auto`. Throws when the audit does. */
  decide(d: AutoDecision): MissionEvent {
    return this.#deps.audit.append({
      missionId: d.missionId,
      kind: 'decision',
      actor: 'mission:auto',
      payload: {
        verdict: d.verdict,
        tool: d.tool,
        class: d.class ?? null,
        target: d.target ?? null,
        reasoning: d.reasoning,
        alternatives: [...d.alternatives],
        ...(d.code !== undefined ? { code: d.code } : {}),
        gate: 'approval',
      },
    });
  }
}
