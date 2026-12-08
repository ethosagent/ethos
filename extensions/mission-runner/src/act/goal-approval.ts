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
   * or null when it does not, plus what a YOLO decision needs (the last attempt's verdict, attempts used
   * and allowed). Decides nothing. Absent: needs_review goals are not reported.
   */
  reviewOf?(goalId: string): GoalReviewFacts | null;
  /**
   * A YOLO mission's accept, reject or retry of a goal in `needs_review`, through the goal review service
   * (`GoalReviewService.decideReview`, the CLI's and the web's path), as `mission:auto`. A refusal is its code.
   */
  decideReview?(
    goalId: string,
    kind: 'accept' | 'reject' | 'retry',
    note: string,
  ): Promise<{ ok: true } | { ok: false; code: string }>;
}

/**
 * What a review decision reads, rebuilt from the stored attempt row (`reviewFactsOf`, packages/wiring
 * `mission-review-facts.ts`, the one builder the merge gate shares). A CHECK is `pass`, `fail` or
 * `unverifiable` (a contested or unverifiable check is neither a pass nor a failure); a RUBRIC item is `pass`,
 * `fail` or unsettled (`contested`, `unverifiable`).
 */
export interface GoalReviewVerdictFacts {
  score: number;
  /** The converge threshold the verifier judged against (the lock's, else the goal's own spec). */
  threshold: number;
  /** The verdict's flags, raw. */
  flags: string[];
  /** A tamper flag is among `flags` (`TAMPER_FLAGS`, extensions/goal-verifier/src/verdict.ts). */
  tampered: boolean;
  /** Checks whose lock strength is `strong`. */
  strongChecks: number;
  checks: number;
  checksPassed: number;
  checksFailed: number;
  /** At least one check and every one of them passed. */
  checksAllPass: boolean;
  rubricFail: number;
  /** Rubric items judged `contested` or `unverifiable`: what a YOLO accept may waive, unless no judge voted on them. */
  rubricUnsettled: number;
  /** Rubric items `unverifiable` with no judge vote at all (`reviewFactsOf`): a YOLO accept never waives these. */
  rubricUnjudged: number;
  /** The attempt's review reason names a missing outcome: never waived. */
  missingOutcome: boolean;
  /**
   * The rubric score over the items a judge voted on (every rubric item but the `rubricUnjudged` ones), 1 when
   * none was. Unweighted: the gate's caller (`autoAcceptedAt`) has no lock weights (`reviewFactsOf`).
   */
  scoreJudged: number;
  /** `deps_changed` / `runner_config_changed` among `flags` (`INFRA_REVIEW_FLAGS`, goal-verifier verdict.ts). */
  infraFlags: string[];
  /** `locked_tests_unseen` is among `flags`: the run attributed no case to a locked test file. */
  lockedTestsUnseen: boolean;
  /** The reason says the runner could not tell locked test files apart (`junit attribution unknown`). */
  attributionUnknown: boolean;
  /** The lock violation is the runner's own baseline mismatch (`workspace baseline listing differs from the lock`). */
  baselineMismatch: boolean;
}

export interface GoalReviewFacts {
  reason: string;
  verdict?: GoalReviewVerdictFacts;
  attemptsUsed?: number;
  maxAttempts?: number;
}

/**
 * The one rule for a YOLO accept that may also LAND (G-MSN-VERIFY): no tamper flag, no `infraFlags` (a dependency or
 * runner change was tamper before the split and stays unlandable here), no `weak_spec` (flag or no
 * strong check), at least one check and every check passing, no failed rubric item, no missing outcome, and a
 * score at or over the threshold, and no rubric item that no judge voted on. The only things waived are contested
 * items and items the judges voted on and could not settle. Used by `MissionGoalApprover` (decide) and by
 * `landableAt` (the merge gate, packages/wiring), so the two cannot disagree. Pinned by goal-approval-yolo.test.ts
 * ("an unjudged rubric item blocks autoLandable") and mission-human-accept-gate.test.ts.
 */
export function autoLandable(v: GoalReviewVerdictFacts): boolean {
  return (
    !v.tampered &&
    v.infraFlags.length === 0 &&
    v.rubricUnjudged === 0 &&
    !v.flags.includes('weak_spec') &&
    v.strongChecks > 0 &&
    v.checksAllPass &&
    v.rubricFail === 0 &&
    !v.missingOutcome &&
    v.score >= v.threshold
  );
}

/**
 * Whether another attempt could change the verdict (YOLO retries only then). False when: the attempt is
 * tampered (the same work trips the same flag), the spec is weak, an outcome is missing, or the checks all pass,
 * no rubric item failed, and every unsettled item is one no judge voted on (a retry cannot add a judge).
 * Pinned by goal-approval-yolo.test.ts ("neither landable nor retryable", "tamper flag", "no judge").
 */
export function autoRetryable(v: GoalReviewVerdictFacts): boolean {
  if (v.tampered || v.infraFlags.length > 0 || v.flags.includes('weak_spec') || v.missingOutcome)
    return false;
  return !(
    v.checksAllPass &&
    v.rubricFail === 0 &&
    v.rubricUnjudged > 0 &&
    v.rubricUnsettled === v.rubricUnjudged
  );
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
 * (`goal_awaiting_approval`) per goal and code.
 *
 * A goal in `needs_review` (`port.reviewOf`): a standard mission only reports it (one `fyi`
 * `goal_needs_review` per goal and reason, which opens the blocked code). A YOLO mission decides it from
 * the last verdict through `port.decideReview` (the review service, no second writer of goal status):
 * a landable attempt (`autoLandable`) is accepted, a non-landable one with attempts left that a retry could
 * change (`autoRetryable`) is retried, and any other gets NO decision (the goal stays in `needs_review` with its
 * `goal_needs_review` fyi and blocked code, so a person can accept it; never an auto-reject). One `decision` event (tool
 * `goal_review`) records an accept or a retry. At most one decision per goal and
 * attempt: its `refId` is `goal-review:<goal>:<attempts used>`, checked with `view.hasEvent` before
 * deciding. A refused decision, or a review with no verdict facts, falls back to the report above.
 * Pinned by "YOLO decides a goal in needs_review" in goal-approval-yolo.test.ts. These decision events
 * are not undoable: they carry no action-ledger row (the ledger covers workspace, git and deploy actions).
 * LIMITATION: the lock is not a review of the checks,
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
  async approveParked(mission: Pick<Mission, 'id' | 'mode'>): Promise<{
    awaiting: boolean;
    noChecks: boolean;
    others: boolean;
    /** A goal's checks lock a file its workspace lacks (`lock_mismatch`): rejecting them is the fix (`goal_checks_unlockable`). */
    unlockable?: true;
    review?: GoalReview;
  }> {
    const { view, audit, port } = this.#deps;
    const yolo = yoloActive(mission.mode, await this.#deps.constitution());
    let awaiting = false;
    let noChecks = false;
    let unlockable = false;
    let others = false;
    let review: GoalReview | undefined;
    for (const item of view.listBacklog(mission.id)) {
      if (item.state !== 'in_goal' || item.goalId === null) continue;
      const goalId = item.goalId;
      if (!yolo) {
        // A standard mission never decides: the owner does. Only the report.
        const asked = port.reviewOf?.(goalId);
        if (asked) review ??= this.#report(mission.id, item.id, goalId, asked.reason);
        continue;
      }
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
        // Not waiting for checks; it may be waiting for a review instead: decided from the verdict.
        const asked = port.reviewOf?.(goalId);
        if (!asked) continue;
        if (await this.#decide(mission.id, goalId, asked)) continue;
        review ??= this.#report(mission.id, item.id, goalId, asked.reason);
        continue;
      }
      awaiting = true;
      if (result.code === 'no_draft') noChecks = true;
      else if (result.code === 'lock_mismatch') unlockable = true;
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
    return {
      awaiting,
      noChecks,
      others,
      ...(unlockable ? { unlockable: true as const } : {}),
      ...(review === undefined ? {} : { review }),
    };
  }

  /** One `fyi` `goal_needs_review` per goal and reason; returns the review the tracker shows. */
  #report(missionId: string, itemId: string, goalId: string, rawReason: string): GoalReview {
    const reason = rawReason.replace(/\s+/g, ' ').trim().slice(0, 200);
    const seen = `goal-review:${goalId}:${reason}`;
    if (!this.#deps.view.hasEvent(missionId, 'fyi', seen)) {
      this.#deps.audit.append({
        missionId,
        kind: 'fyi',
        actor: 'system',
        refStore: 'goals',
        refId: seen,
        payload: {
          code: 'goal_needs_review',
          title: `Goal ${goalId} needs a review`,
          goal_id: goalId,
          reason,
          backlog_item_id: itemId,
        },
      });
    }
    return { goalId, reason };
  }

  /**
   * Decides a goal's review from its verdict (YOLO only; the caller checked). True when the goal needs
   * nothing more from the owner this tick: decided now, or already decided for this attempt. False when
   * there is nothing to decide with (no verdict facts or no service) or the service refused.
   */
  async #decide(missionId: string, goalId: string, asked: GoalReviewFacts): Promise<boolean> {
    const { view, audit, port } = this.#deps;
    const { attemptsUsed, maxAttempts, verdict } = asked;
    if (!port.decideReview || attemptsUsed === undefined || maxAttempts === undefined) return false;
    const refId = `goal-review:${goalId}:${attemptsUsed}`;
    if (view.hasEvent(missionId, 'decision', refId)) return true;
    const pass = verdict !== undefined && autoLandable(verdict);
    // Not landable with no attempt left: NO decision (never an auto-reject): the review stays for a person.
    if (!pass && attemptsUsed >= maxAttempts) return false;
    // Not landable and a retry cannot change it (tamper, weak spec, missing outcome, nothing a judge could settle): leave it.
    if (!pass && verdict !== undefined && !autoRetryable(verdict)) return false;
    const kind = pass ? 'accept' : 'retry';
    const reason = asked.reason.replace(/\s+/g, ' ').trim().slice(0, 200);
    const judged =
      verdict === undefined
        ? 'no verdict'
        : `score ${verdict.score} against threshold ${verdict.threshold} (${verdict.checksPassed} of ${verdict.checks} checks passed, ${verdict.checksFailed} failed, ${verdict.rubricUnsettled} rubric items unsettled)`;
    const reasoning = `${kind === 'accept' ? 'accepted' : 'retried'} the review of goal ${goalId} (${reason}): ${judged}, attempt ${attemptsUsed} of ${maxAttempts}, because the mission is YOLO`;
    const done = await port.decideReview(goalId, kind, reasoning);
    if (!done.ok) return false;
    audit.append({
      missionId,
      kind: 'decision',
      actor: 'mission:auto',
      refStore: 'goals',
      refId,
      payload: {
        verdict: 'allow',
        mode: 'yolo',
        tool: 'goal_review',
        class: null,
        target: goalId,
        reasoning,
        alternatives: ['leave the goal for the owner to review'],
        gate: 'approval',
      },
    });
    return true;
  }
}
