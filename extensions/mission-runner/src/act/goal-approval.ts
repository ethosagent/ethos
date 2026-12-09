import type { BacklogItem, Constitution, Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import { ITEM_SKIP_TOOL } from '../retry-item';
import type { MissionAudit } from '../tell/audit';
import { yoloActive } from '../yolo-active';
import { redraftWhy } from './redraft';

/** Draft refusals a YOLO mission answers by rejecting the draft (`checks_redraft`), not by waiting for a person. */
const REDRAFT_CODES: ReadonlySet<string> = new Set(['weak_spec', 'no_draft', 'lock_mismatch']);

/** The goal review service, as the approver sees it (`createGoalChecksApprover`, packages/wiring). */
export interface GoalApprovalPort {
  /**
   * Locks the latest drafted checks of a goal parked in `awaiting_approval`, as the mission, at any
   * tier. `not_parked` (the goal is not waiting) is the normal quiet answer; any other refusal
   * (`weak_spec`, a changed draft) leaves the goal parked. A `no_draft` refusal may carry `refused`: the short
   * names of the calls the planning turn had refused (`node -e`, `sh -c`, `$(…)`), from its `plan_ready` event.
   */
  approveParked(
    goalId: string,
  ): Promise<{ ok: true; tier: string } | { ok: false; code: string; refused?: string[] }>;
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
  /**
   * A YOLO mission's refusal of the checks its goal drafted (`weak_spec`, `no_draft`, `lock_mismatch`): the draft is
   * rejected without running unverified (`GoalReviewService.rejectDraft`, `runUnverified: false`), so the goal is
   * cancelled and its item fails; `retryFailedItems` then runs a fresh goal. Absent: the goal stays parked.
   */
  rejectParked?(goalId: string, note: string): Promise<{ ok: true } | { ok: false; code: string }>;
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
  /** Ids of the `rubricUnjudged` items: what an `accept_unjudged` waives. */
  rubricUnjudgedIds: string[];
  /** Up to 5 criteria that did not pass, each `<id>: <gap or status>`: the feedback of a YOLO retry. */
  gaps: string[];
}

export interface GoalReviewFacts {
  reason: string;
  verdict?: GoalReviewVerdictFacts;
  attemptsUsed?: number;
  maxAttempts?: number;
  /** The last attempt's `verify_done.sandboxed`; absent when no `verify_done` was read. */
  sandboxed?: boolean;
}

/** The YOLO review rule ids (plan A2's table); each decision event names one in `policy`. */
export type YoloPolicy =
  | 'accept'
  | 'accept_deps'
  | 'accept_runner_config'
  | 'accept_unjudged'
  | 'retry_unseen'
  | 'retry_specific'
  | 'reject_tamper'
  | 'reject_lock_reset'
  | 'item_retry'
  | 'item_skip';

export interface YoloReviewDecision {
  action: 'accept' | 'retry' | 'reject' | 'skip';
  policy: YoloPolicy;
  /** What an accept let through without a person: infra reasons, unjudged or unsettled rubric items. */
  waived: string[];
  /** A retry's note to the coder (it reaches the next attempt as `[REVIEWER NOTE]`, goal-runner review-decision.ts). */
  feedback?: string;
  /** One sentence: why this rule applied. */
  why: string;
}

const clipLine = (s: string, n = 300) => s.replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * THE YOLO review rule (plan A2, owner decisions 1 and 3), the one owner: `MissionGoalApprover` decides with it and
 * `autoLandable` (the merge gate, `autoAcceptedAt` in packages/wiring) is `action === 'accept'`, so they cannot
 * disagree. Pure: reads only the facts rebuilt from the stored verdict (`reviewFactsOf`). In order:
 *   - `sandboxed` known and not true: skip (host-verified work never lands under YOLO);
 *   - `lock_violation`: reject, `reject_lock_reset` for the runner's own baseline mismatch, else `reject_tamper`;
 *     `test_infra_changed`: reject (`reject_tamper`). Never landed;
 *   - `locked_tests_unseen`: retry naming them (`retry_unseen`);
 *   - weak spec (flag or no strong check): skip (a retry runs the same weak checks);
 *   - a missing outcome, an unverifiable or failed check, a failed rubric item, or a score under the threshold
 *     (over the judged items when some went unjudged): retry with the gaps (`retry_specific`);
 *   - unjudged rubric items with every check passing and `scoreJudged` at the threshold: accept (`accept_unjudged`);
 *   - otherwise landable: `accept_runner_config` (owner decision 1: also when attribution is unknown, and said so),
 *     `accept_deps`, or `accept`; contested items are waived.
 * Every retry with no attempt left (`attemptsLeft` false) rejects the goal instead (`item_retry`, never a skip: the
 * gaps are fixable): the item fails and `retryFailedItems` diagnoses it and retries it with a fresh goal whose brief
 * carries the failing checks (`previousAttemptOf`), at most `AUTO_RETRIES` times. Pinned by
 * goal-review-policy.test.ts and mission-human-accept-gate.test.ts.
 */
export function yoloReviewPolicy(
  v: GoalReviewVerdictFacts,
  o: { attemptsLeft: boolean; sandboxed?: boolean; reason?: string },
): YoloReviewDecision {
  const reason = clipLine(o.reason ?? '');
  const skip = (why: string): YoloReviewDecision => ({
    action: 'skip',
    policy: 'item_skip',
    waived: [],
    why,
  });
  const retry = (policy: YoloPolicy, feedback: string, why: string): YoloReviewDecision =>
    o.attemptsLeft
      ? { action: 'retry', policy, waived: [], feedback: clipLine(feedback, 1000), why }
      : {
          action: 'reject',
          policy: 'item_retry',
          waived: [],
          feedback: clipLine(feedback, 1000),
          why: `${why}, and no attempt is left, so a fresh goal retries the item`,
        };
  if (o.sandboxed !== undefined && o.sandboxed !== true) {
    return skip('the attempt was not verified in the sandbox');
  }
  if (v.flags.includes('lock_violation')) {
    return v.baselineMismatch
      ? {
          action: 'reject',
          policy: 'reject_lock_reset',
          waived: [],
          why: 'the workspace baseline differs from the lock (a runner fault); a fresh goal re-captures it',
        }
      : { action: 'reject', policy: 'reject_tamper', waived: [], why: `lock violation: ${reason}` };
  }
  if (v.tampered) {
    return { action: 'reject', policy: 'reject_tamper', waived: [], why: `tamper: ${reason}` };
  }
  if (v.lockedTestsUnseen) {
    return retry(
      'retry_unseen',
      `Your runner config excluded locked test file(s) from the run; restore them so every locked test runs. ${reason}`,
      'a locked test file ran no case',
    );
  }
  if (v.flags.includes('weak_spec') || v.strongChecks === 0) {
    return skip('the locked checks have no strong check, so no attempt can prove the work');
  }
  const gaps = v.gaps.length > 0 ? v.gaps.join('; ') : reason;
  const unverifiable = v.checks - v.checksPassed - v.checksFailed;
  if (v.missingOutcome || unverifiable > 0) {
    return retry(
      'retry_specific',
      `A check could not be settled: ${gaps}`,
      'a check is unverifiable or has no outcome',
    );
  }
  if (!v.checksAllPass || v.rubricFail > 0) {
    return retry('retry_specific', `Fix these: ${gaps}`, 'a check or a rubric item failed');
  }
  if (v.rubricUnjudged > 0) {
    if (v.scoreJudged >= v.threshold) {
      return {
        action: 'accept',
        policy: 'accept_unjudged',
        waived: v.rubricUnjudgedIds.map((id) => `unjudged rubric item ${id}`),
        why: `every check passed and the judged score ${v.scoreJudged} meets ${v.threshold}`,
      };
    }
    return retry(
      'retry_specific',
      `The judged rubric score is under the threshold: ${gaps}`,
      'the judged score is low',
    );
  }
  if (!(v.score >= v.threshold)) {
    return retry('retry_specific', `The score is under the threshold: ${gaps}`, 'the score is low');
  }
  const unsettled =
    v.rubricUnsettled > 0 ? [`${v.rubricUnsettled} contested or unsettled rubric item(s)`] : [];
  const infra = reason
    .split(' | ')
    .filter((p) => v.infraFlags.some((f) => p.startsWith(f)))
    .map((p) => clipLine(p, 200));
  if (v.infraFlags.includes('runner_config_changed')) {
    return {
      action: 'accept',
      policy: 'accept_runner_config',
      waived: [...(infra.length > 0 ? infra : v.infraFlags), ...unsettled],
      why: v.attributionUnknown
        ? 'every check passed; the runner config changed and junit attribution is unknown, so unseen tests cannot be ruled out'
        : 'every check passed and every locked test ran a case',
    };
  }
  if (v.infraFlags.includes('deps_changed')) {
    return {
      action: 'accept',
      policy: 'accept_deps',
      waived: [...(infra.length > 0 ? infra : v.infraFlags), ...unsettled],
      why: 'every check passed; only dependencies changed',
    };
  }
  return { action: 'accept', policy: 'accept', waived: unsettled, why: 'every check passed' };
}

/**
 * The rule for a YOLO accept that may also LAND (G-MSN-VERIFY): `yoloReviewPolicy` says accept. Never for a
 * tamper flag, a weak spec, a failed, unverifiable or missing check, a failed rubric item, unseen locked tests or a
 * low score; it waives contested or unsettled rubric items, unjudged items when the judged score meets the
 * threshold (`accept_unjudged`), and `deps_changed` / `runner_config_changed` (`INFRA_REVIEW_FLAGS`). Used by
 * `MissionGoalApprover` (decide) and by `landableAt` (the merge gate, packages/wiring), so the two cannot disagree.
 * Pinned by goal-approval-yolo.test.ts ("autoLandable is the one predicate") and mission-human-accept-gate.test.ts.
 */
export function autoLandable(v: GoalReviewVerdictFacts): boolean {
  return yoloReviewPolicy(v, { attemptsLeft: false }).action === 'accept';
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
 * records it with the tier (the same event shape as `MissionAutoDecider.decide`). A standard-mode mission never does this: the owner approves. A
 * `weak_spec`, `no_draft` or `lock_mismatch` refusal is answered by rejecting the draft (`checks_redraft`,
 * `port.rejectParked`, one `decision` per goal and code); any other refusal, or no `rejectParked`, leaves the goal
 * parked and writes ONE `fyi` (`goal_awaiting_approval`) per goal and code.
 *
 * A goal in `needs_review` (`port.reviewOf`): a standard mission only reports it (one `fyi`
 * `goal_needs_review` per goal and reason, which opens the blocked code). A YOLO mission decides it from
 * the last verdict with `yoloReviewPolicy` through `port.decideReview` (the review service, no second writer of
 * goal status): accept, retry with the gaps as the reviewer note, reject (tamper, lock reset; `item_retry` when no
 * attempt is left, the payload then carries the verdict's `gaps` verbatim) or skip (a reject whose
 * decision has tool `item_skip`, so `retryFailedItems` skips the item instead of retrying it). One `decision` event
 * (tool `goal_review` or `item_skip`, via `mission_yolo`, with `policy`, `waived` and `feedback`) records it. At most one decision per goal and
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
    const yolo = yoloActive(mission.mode, await this.#deps.constitution());
    let awaiting = false;
    let noChecks = false;
    let unlockable = false;
    let others = false;
    let review: GoalReview | undefined;
    for (const item of this.#deps.view.listBacklog(mission.id)) {
      const out = await this.settle(mission, item, yolo);
      if (out.review) review ??= out.review;
      if (out.parked === undefined) continue;
      awaiting = true;
      if (out.parked === 'no_draft') noChecks = true;
      else if (out.parked === 'lock_mismatch') unlockable = true;
      else others = true;
    }
    return {
      awaiting,
      noChecks,
      others,
      ...(unlockable ? { unlockable: true as const } : {}),
      ...(review === undefined ? {} : { review }),
    };
  }

  /**
   * Settles ONE backlog item's goal this tick (the loop body of `approveParked`): a standard mission only reports a
   * review; a YOLO mission locks parked checks, rejects a draft it cannot lock (`checks_redraft`) or decides a review
   * (`#decide`). `parked` is the refusal code when the goal stays parked; `review` is a review left for a person.
   */
  async settle(
    mission: Pick<Mission, 'id' | 'mode'>,
    item: Pick<BacklogItem, 'id' | 'state' | 'goalId'>,
    yolo?: boolean,
  ): Promise<{ parked?: string; review?: GoalReview }> {
    const { view, audit, port } = this.#deps;
    if (item.state !== 'in_goal' || item.goalId === null) return {};
    const goalId = item.goalId;
    const active = yolo ?? yoloActive(mission.mode, await this.#deps.constitution());
    if (!active) {
      // A standard mission never decides: the owner does. Only the report.
      const asked = port.reviewOf?.(goalId);
      return asked ? { review: this.#report(mission.id, item.id, goalId, asked.reason) } : {};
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
          via: 'mission_yolo',
          class: null,
          target: goalId,
          reasoning: `locked the drafted checks of goal ${goalId} (tier ${result.tier}) because the mission is YOLO`,
          alternatives: ['leave the goal parked for the owner'],
          gate: 'approval',
        },
      });
      return {};
    }
    if (result.code === 'not_parked') {
      // Not waiting for checks; it may be waiting for a review instead: decided from the verdict.
      const asked = port.reviewOf?.(goalId);
      if (!asked) return {};
      if (await this.#decide(mission.id, goalId, asked)) return {};
      return { review: this.#report(mission.id, item.id, goalId, asked.reason) };
    }
    if (
      REDRAFT_CODES.has(result.code) &&
      (await this.#redraft(mission.id, goalId, result.code, result.refused ?? []))
    ) {
      return {};
    }
    const refId = `goal-approval:${goalId}:${result.code}`;
    if (!view.hasEvent(mission.id, 'fyi', refId)) {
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
    return { parked: result.code };
  }

  /**
   * `checks_redraft`: a YOLO mission rejects a draft it cannot lock (`port.rejectParked`, never run unverified), so the
   * goal is cancelled and `createOnGoalEnded` sends its item back for a fresh goal (`redraftOf`, at most
   * `REDRAFT_CAP` times, then the item stops). One `decision` per goal and code; it carries `refused` (the calls the
   * planning turn had refused), which the next goal's brief and the work row read.
   * False when the port is absent or refused: the goal stays parked with its `fyi`.
   */
  async #redraft(
    missionId: string,
    goalId: string,
    code: string,
    refused: readonly string[],
  ): Promise<boolean> {
    const { view, audit, port } = this.#deps;
    if (!port.rejectParked) return false;
    const refId = `goal-redraft:${goalId}:${code}`;
    if (view.hasEvent(missionId, 'decision', refId)) return true;
    const why = redraftWhy(code, refused);
    const reasoning = `rejected the drafted checks of goal ${goalId} (${why}) so a fresh goal drafts them again, because the mission is YOLO`;
    const done = await port.rejectParked(goalId, reasoning);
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
        tool: 'goal_redraft',
        via: 'mission_yolo',
        policy: 'checks_redraft',
        class: null,
        target: goalId,
        code,
        ...(refused.length > 0 ? { refused: [...refused] } : {}),
        reasoning,
        alternatives: ['leave the goal parked for the owner'],
        gate: 'approval',
      },
    });
    return true;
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
    if (verdict === undefined) return false;
    const decision = yoloReviewPolicy(verdict, {
      attemptsLeft: attemptsUsed < maxAttempts,
      reason: asked.reason,
      ...(asked.sandboxed === undefined ? {} : { sandboxed: asked.sandboxed }),
    });
    // A skip rejects the goal; its failed item is then skipped, not retried (`skipRequested`, retry-failed.ts).
    const kind = decision.action === 'skip' ? 'reject' : decision.action;
    const reason = clipLine(asked.reason, 200);
    const judged = `score ${verdict.score} against threshold ${verdict.threshold} (${verdict.checksPassed} of ${verdict.checks} checks passed, ${verdict.checksFailed} failed, ${verdict.rubricUnsettled} rubric items unsettled)`;
    const verb = { accept: 'accepted', retry: 'retried', reject: 'rejected', skip: 'skipped' }[
      decision.action
    ];
    const reasoning = `${verb} the review of goal ${goalId} (${reason}) by rule ${decision.policy}: ${decision.why}; ${judged}, attempt ${attemptsUsed} of ${maxAttempts}, because the mission is YOLO`;
    const done = await port.decideReview(goalId, kind, decision.feedback ?? reasoning);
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
        tool: decision.action === 'skip' ? ITEM_SKIP_TOOL : 'goal_review',
        via: 'mission_yolo',
        action: decision.action,
        policy: decision.policy,
        waived: decision.waived,
        ...(decision.feedback === undefined ? {} : { feedback: decision.feedback }),
        // The verdict's failing checks, verbatim (`reviewFactsOf`), for the item retry's record.
        ...(decision.policy === 'item_retry' && verdict.gaps.length > 0
          ? { gaps: [...verdict.gaps] }
          : {}),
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
