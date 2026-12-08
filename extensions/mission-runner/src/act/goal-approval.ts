import type { Constitution, Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';
import { yoloActive } from '../yolo-active';

/** The goal review service, as the approver sees it (`createGoalChecksApprover`, packages/wiring). */
export interface GoalApprovalPort {
  /**
   * Locks the latest drafted checks of a goal parked in `awaiting_approval`, as the mission, at any
   * tier. `not_parked` (the goal is not waiting) is the normal quiet answer; any other refusal
   * (`weak_spec`, a changed draft) leaves the goal parked.
   */
  approveParked(goalId: string): Promise<{ ok: true; tier: string } | { ok: false; code: string }>;
  /**
   * READ-ONLY: the reason a goal sits in `needs_review` (the verifier or the runner asked for a person),
   * or null when it does not. Decides nothing. Absent: needs_review goals are not reported.
   */
  reviewOf?(goalId: string): { reason: string } | null;
}

/** A goal waiting for a person's review, as the tracker shows it (`goal_needs_review`). */
export interface GoalReview {
  goalId: string;
  reason: string;
}

export interface MissionGoalApproverDeps {
  view: Pick<MissionStoreNoUpdate, 'listBacklog' | 'hasEvent'>;
  constitution: () => Promise<Constitution>;
  audit: Pick<MissionAudit, 'append'>;
  port: GoalApprovalPort;
}

/**
 * Owner decision 4: a YOLO mission never waits for a person to approve the checks its own goal drafted.
 * Each tick, for a mission whose YOLO is active (`yoloActive`: mode `yolo` AND `missions.allowYolo`),
 * every `in_goal` backlog item's goal that is parked in `awaiting_approval` has its drafted checks
 * locked through the review service, at any tier (T2 included: the lock is not the judge, the
 * cross-family judge rule still applies to its rubric), and one `decision` event by `mission:auto`
 * records it with the tier (the same event shape as `MissionAutoDecider.decide`). A standard-mode mission never does this: the owner approves. A refusal
 * (a weak spec needs a person's acknowledgement) leaves the goal parked and writes ONE `fyi`
 * (`goal_awaiting_approval`) per goal and code. A goal in `needs_review` is only reported (`port.reviewOf`,
 * one `fyi` `goal_needs_review` per goal and reason): a YOLO mission does not retry or decide a review
 * (pinned by "a goal in needs_review is reported" in goal-approval-yolo.test.ts). LIMITATION: the lock is not a review of the checks,
 * so a YOLO mission trusts what its own coder drafted; the verified commit still has to pass them
 * in the sandbox. Enforcer of "YOLO only": `approveParked`; pinned by `goal-approval-yolo.test.ts`.
 */
export class MissionGoalApprover {
  readonly #deps: MissionGoalApproverDeps;

  constructor(deps: MissionGoalApproverDeps) {
    this.#deps = deps;
  }

  /**
   * `awaiting` is true when a goal was left parked this tick (a refusal other than `not_parked`):
   * `BlockedTracker` shows it. `noChecks` is true when one of them is parked with NO drafted checks
   * (`no_draft`): nothing can be approved, so its blocked reason (`goal_no_checks`) names the command
   * that drafts them instead of asking for an approval that cannot happen. `others` is true when a goal
   * is parked for any other reason, so a tick with both kinds opens both blocked codes.
   */
  async approveParked(
    mission: Pick<Mission, 'id' | 'mode'>,
  ): Promise<{ awaiting: boolean; noChecks: boolean; others: boolean; review?: GoalReview }> {
    const { view, audit, port } = this.#deps;
    if (!yoloActive(mission.mode, await this.#deps.constitution())) {
      return { awaiting: false, noChecks: false, others: false };
    }
    let awaiting = false;
    let noChecks = false;
    let others = false;
    let review: GoalReview | undefined;
    for (const item of view.listBacklog(mission.id)) {
      if (item.state !== 'in_goal' || item.goalId === null) continue;
      const goalId = item.goalId;
      const result = await port.approveParked(goalId);
      if (result.ok) {
        // The same `decision` event `MissionAutoDecider.decide` writes (yolo.ts), by `mission:auto`.
        audit.append({
          missionId: mission.id,
          kind: 'decision',
          actor: 'mission:auto',
          refStore: 'goals',
          refId: goalId,
          payload: {
            verdict: 'allow',
            mode: 'yolo',
            tool: 'goal_checks',
            class: null,
            target: goalId,
            reasoning: `locked the drafted checks of goal ${goalId} (tier ${result.tier}) because the mission is YOLO`,
            alternatives: ['leave the goal parked for the owner'],
            gate: 'approval',
          },
        });
        continue;
      }
      if (result.code === 'not_parked') {
        // Not waiting for checks; it may be waiting for a review instead. Reported, never decided here:
        // no auto-retry (a lock violation would loop).
        const asked = port.reviewOf?.(goalId);
        if (asked === undefined || asked === null) continue;
        const reason = asked.reason.replace(/\s+/g, ' ').trim().slice(0, 200);
        review ??= { goalId, reason };
        const seen = `goal-review:${goalId}:${reason}`;
        if (view.hasEvent(mission.id, 'fyi', seen)) continue;
        audit.append({
          missionId: mission.id,
          kind: 'fyi',
          actor: 'system',
          refStore: 'goals',
          refId: seen,
          payload: {
            code: 'goal_needs_review',
            title: `Goal ${goalId} needs a review`,
            goal_id: goalId,
            reason,
            backlog_item_id: item.id,
          },
        });
        continue;
      }
      awaiting = true;
      if (result.code === 'no_draft') noChecks = true;
      else others = true;
      const refId = `goal-approval:${goalId}:${result.code}`;
      if (view.hasEvent(mission.id, 'fyi', refId)) continue;
      audit.append({
        missionId: mission.id,
        kind: 'fyi',
        actor: 'system',
        refStore: 'goals',
        refId,
        payload: {
          code: 'goal_awaiting_approval',
          title: `Goal ${goalId} is waiting for its checks to be approved`,
          reason_code: result.code,
          goal_id: goalId,
          backlog_item_id: item.id,
        },
      });
    }
    return { awaiting, noChecks, others, ...(review === undefined ? {} : { review }) };
  }
}
