import {
  type BeforeToolCallPayload,
  type Constitution,
  MISSION_ASKED_PREFIX,
  type MissionActor,
  type MissionAskVerdict,
  type MissionEvent,
  type MissionGateClass,
} from '@ethosagent/types';
import { approvalText, argsShaOf } from './act/approval-text';
import {
  type DecideMissionCallDeps,
  decideMissionCall,
  irreversibleClassOf,
} from './act/grant-gate';
import type { GuardResult } from './act/guard';
import { clipText } from './act/text-limits';
import { missionActor } from './actor';
import { sha256 } from './sha256';
import type { MissionAudit } from './tell/audit';
import type { MissionDecisionService } from './tell/questions';
import { yoloActive } from './yolo-active';

// `composeMissions` binds `MissionAutoDecider.answer` to the predicate's `missionAsk` seam in Task
// 2.5; the predicate prefixes a refusal with `out of mission grant: `.

export interface MissionAutoDeciderDeps extends DecideMissionCallDeps {
  audit: Pick<MissionAudit, 'append'>;
  /** Read per call, so turning `missions.allowYolo` off takes effect on the next call. */
  constitution: () => Promise<Constitution>;
  /**
   * Standard mode only: a `pass` (a call the owner would be asked about) becomes a non-blocking
   * question to the owner and the call is refused for now. Absent, a `pass` reaches the existing
   * ask path unchanged. YOLO never uses it (`mission-yolo-never-waits.test.ts`).
   */
  questions?: Pick<MissionDecisionService, 'ask' | 'takeApproval'>;
  /** The backlog item the call's session works on, so the question parks that one item. */
  itemOf?: (sessionId: string) => Promise<string | null>;
}

export interface AutoDecision {
  missionId: string;
  tool: string;
  class?: MissionGateClass;
  target?: string;
  verdict: 'allow' | 'refuse' | 'pass' | 'deny';
  /** The danger reason (or reviewer reason) the call was asked with. */
  reasoning: string;
  alternatives: readonly string[];
  /** The refusal code, for a `refuse`. */
  code?: string;
  /** `standard`: logged as the mission itself, never as `mission:auto`. Default `yolo`. */
  mode?: 'yolo' | 'standard';
  /** Overrides the actor (the smart reviewer's deny is `reviewer`). */
  actor?: MissionActor;
  /** YOLO: the policy row of the decision table (`yolo.call.in_grant`, `yolo.call.out_of_grant`). */
  policy?: string;
}

const ALTERNATIVES = ['refuse the call', 'ask the owner'] as const;
/** Audit payload limits: tool and target come from model arguments, so they are clipped. */
const TOOL_MAX = 200;
const TARGET_MAX = 200;
const REASONING_MAX = 500;

/**
 * Decides, without a person, the calls a mission's approval path would ask about (plan D11).
 *
 * `answer` is the `missionAsk` implementation. It reuses `decideMissionCall` (guard, tool meta,
 * `grantCovers`) so the grant gate and this decider can never disagree. Per mode:
 * - `yolo` (the mission's mode AND constitution `missions.allowYolo`): in grant, `allow`; out of
 *   grant, `refuse` with the code. Both are logged as a `decision` event with actor `mission:auto`
 *   (reasoning and alternatives). It never waits. An allow whose decision cannot be recorded is a
 *   refusal (`decision_not_recorded`); a refusal stays a refusal when its log write fails.
 *   (A `yolo` mission while `allowYolo` is off is treated as `standard` here; that is defence in
 *   depth, because `validateCharter` (charter.ts:313, `yolo_not_allowed`) makes the charter invalid
 *   first.)
 * - `standard`: `allow` only for a call whose target was matched against a NAMED grant entry (a
 *   class the level grants and the grant covers; the grant is the owner's signed approval of that
 *   class). `workspace` (terminal, run_tests, lint) is covered unconditionally by
 *   `grantCovers`, and the irreversible classes need the owner once per action (D12), so both, and
 *   every call with no class, `pass`. Each allow and each pass is logged as a `decision` event with
 *   actor `mission:<id>` and payload `mode: 'standard'` (never `mission:auto`); an allow whose write
 *   fails is refused (`decision_not_recorded`), a pass stays a pass. A refusal out of grant is not
 *   logged here (the grant gate's `tool_blocked` is its record).
 *   With `questions` wired (Task 2.6a) a `pass` queues one non-blocking question for the owner
 *   (`MissionDecisionService.ask`, parking the item `itemOf` names) and returns `asked`: the
 *   predicate refuses the call for now with "asked the owner: ...". An answer that approves arms a
 *   one-shot approval (`takeApproval`) that allows the retried call once. Without `questions` a
 *   `pass` is the old unattended refusal ("no human is present to approve ...").
 * - a session that is not a mission's: `pass`.
 *
 * The YOLO decision table (owner requirement: no approvals from the owner under YOLO). Every row is
 * decided here, recorded as a `decision` (actor `mission:auto`, `via: 'mission_yolo'`, a `policy`
 * id and the reasoning), and NONE reaches `#askOwner`: the standard branch is unreachable once
 * `yolo` is true. Pinned by `__tests__/yolo-decision-table.test.ts`.
 *
 * | `decideMissionCall` says                                | standard               | YOLO                                  |
 * |---------------------------------------------------------|------------------------|---------------------------------------|
 * | `pass` (the session is not a mission's)                 | `pass`                 | `pass` (not a mission call at all)    |
 * | `allow`, a class named in the grant (pr_open, deploy..) | `allow`                | `allow` (`yolo.call.in_grant`)        |
 * | `allow`, `workspace` (terminal, run_tests, lint)        | ask the owner          | `allow` (`yolo.call.in_grant`)        |
 * | `allow`, no class (effect `none`, sandbox-local)        | ask the owner          | `allow` (`yolo.call.in_grant`)        |
 * | `allow`, an irreversible class the grant names, level 4 | ask the owner (D12)    | `allow` (`yolo.call.in_grant`)        |
 * | `refuse` (`above_level`, `out_of_grant`, `over_cap`,    | `refuse`               | `refuse` (`yolo.call.out_of_grant`);  |
 * |   `irreversible_not_granted`, `tool_unclassified`,      |                        |   the agent gets the code and adapts  |
 * |   `class_paused_by_breaker`, guard refusals)            |                        |                                       |
 * | allow whose decision row cannot be written              | `decision_not_recorded`| `refuse` `decision_not_recorded`      |
 *
 * The safety floor is `decideMissionCall` itself (guard, level, `grantCovers`, caps, breaker): YOLO
 * only removes the question, never a refusal.
 *
 * What never reaches it: a hardline command, a command substitution, a smart-reviewer deny and a
 * personality deny rule. Enforcers: `createDangerPredicate` (packages/wiring/src/danger-predicate.ts,
 * consult points) and `enforceBeforeToolCall` (packages/core/src/agent-loop/stages/per-call-enforcement.ts).
 * Pinned from this side by `packages/wiring/src/__tests__/mission-hardline-absolute.test.ts` and
 * `mission-yolo-deny-rule.test.ts`; the decision log by `yolo-decision-log.test.ts` (same dir; they
 * live in wiring because they import the real predicate and an extension may not import wiring).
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
  ): Promise<MissionAskVerdict> => {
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
      seen?.ok === true && yoloActive(seen.mission.mode, await this.#deps.constitution());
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
          this.decide({
            ...base,
            verdict: 'refuse',
            code: decision.code,
            policy: 'yolo.call.out_of_grant',
          });
        } catch {
          // Refused either way; the grant gate has its own `tool_blocked` record of this call.
        }
      }
      return { verdict: 'refuse', why: decision.code };
    }
    // YOLO never asks: every `allow` of the shared gate is the mission's to take (table above).
    if (yolo) return this.#allow({ ...base, verdict: 'allow', policy: 'yolo.call.in_grant' });
    // Standard: only a target matched against a named grant entry is allowed here. `workspace` is
    // covered unconditionally and an irreversible class needs the owner (D12), so those pass.
    const standard = { ...base, mode: 'standard' as const };
    const named =
      decision.class !== undefined &&
      decision.class !== 'workspace' &&
      irreversibleClassOf(decision.class) === null;
    if (!named) {
      const asker = this.#deps.questions;
      const itemId = (await this.#deps.itemOf?.(payload.sessionId).catch(() => null)) ?? undefined;
      const argsSha = argsShaOf(payload.toolName, payload.args);
      const claim = {
        tool: payload.toolName,
        argsSha,
        ...(itemId !== undefined ? { itemId } : {}),
      };
      // One question per call and item: the same call by another item is its own question.
      const key = sha256(JSON.stringify([argsSha, itemId ?? null])).slice(0, 24);
      if (asker?.takeApproval(decision.missionId, key, claim) === true) {
        return this.#allow({
          ...standard,
          verdict: 'allow',
          reasoning: `${reason} (approved by the owner)`,
        });
      }
      try {
        this.decide({ ...standard, verdict: 'pass' });
      } catch {
        // A pass stays a pass; the eventual refusal by the unattended gate is its own record.
      }
      if (asker === undefined) return { verdict: 'pass' };
      return this.#askOwner(asker, decision, payload, reason, { key, argsSha, itemId });
    }
    return this.#allow({ ...standard, verdict: 'allow' });
  };

  /** An allow is returned only once its `decision` row is written; a failed write refuses the call. */
  #allow(d: AutoDecision): MissionAskVerdict {
    try {
      this.decide(d);
    } catch {
      return { verdict: 'refuse', why: 'decision_not_recorded' };
    }
    return { verdict: 'allow' };
  }

  /**
   * Queues the non-blocking question for a call the owner would be asked about, parking the one
   * item the session works on. The call is refused for now with `asked`; a failure to ask leaves
   * the old `pass` (the unattended gate then refuses it as before).
   */
  async #askOwner(
    asker: Pick<MissionDecisionService, 'ask'>,
    decision: { missionId: string; target?: string },
    payload: BeforeToolCallPayload,
    reason: string,
    bound: { key: string; argsSha: string; itemId: string | undefined },
  ): Promise<MissionAskVerdict> {
    try {
      const { key, argsSha, itemId } = bound;
      const res = await asker.ask({
        missionId: decision.missionId,
        // The call's real arguments, so the owner approves what will run (`approvalText`).
        text: approvalText({
          toolName: payload.toolName,
          ...(decision.target !== undefined ? { target: decision.target } : {}),
          reason,
          args: payload.args,
          argsSha,
        }),
        options: [{ label: 'Allow once', approve: true }, { label: 'Do not allow' }],
        key,
        call: { tool: payload.toolName, argsSha },
        ...(itemId !== undefined ? { itemId } : {}),
      });
      if (res.kind !== 'asked') return { verdict: 'pass' };
      return {
        verdict: 'asked',
        why: `${MISSION_ASKED_PREFIX}this call is waiting for their answer and has not run; carry on with other work`,
      };
    } catch {
      return { verdict: 'pass' };
    }
  }

  /**
   * Logs a smart-reviewer deny as a `decision` (verdict `deny`, actor `reviewer`) on the call's
   * mission. A session that is not a mission's is a no-op; every error is swallowed, because the
   * denial itself is already returned by the predicate. Bound to `onSmartDeny`.
   */
  readonly reviewerDenied = async (
    payload: BeforeToolCallPayload,
    reason: string,
  ): Promise<void> => {
    try {
      const missionId = await this.#deps.sessionMission(payload.sessionId);
      if (missionId === null) return;
      this.decide({
        missionId,
        tool: payload.toolName,
        verdict: 'deny',
        reasoning: reason,
        alternatives: ALTERNATIVES,
        actor: 'reviewer',
      });
    } catch {
      // Best effort: the denial stands either way.
    }
  };

  /**
   * Appends one `decision` event: actor `mission:auto` (YOLO), `mission:<id>` (`mode: 'standard'`)
   * or the given `actor`. Free text is clipped (`clipText`). Throws when the audit does.
   */
  decide(d: AutoDecision): MissionEvent {
    const standard = d.mode === 'standard';
    return this.#deps.audit.append({
      missionId: d.missionId,
      kind: 'decision',
      actor: d.actor ?? (standard ? missionActor(d.missionId) : 'mission:auto'),
      payload: {
        verdict: d.verdict,
        mode: d.mode ?? 'yolo',
        tool: clipText(d.tool, TOOL_MAX),
        class: d.class ?? null,
        target: d.target === undefined ? null : clipText(d.target, TARGET_MAX),
        reasoning: clipText(d.reasoning, REASONING_MAX),
        alternatives: [...d.alternatives],
        ...(d.code !== undefined ? { code: d.code } : {}),
        ...(d.policy !== undefined ? { policy: d.policy, via: 'mission_yolo' } : {}),
        gate: 'approval',
      },
    });
  }
}
