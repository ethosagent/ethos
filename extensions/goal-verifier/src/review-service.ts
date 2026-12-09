// The one service behind every human decision on a goal's drafted checks (web, CLI, channel card).
//
// What this file guarantees, and what enforces it (project rule 12):
//   - an approval binds to the exact draft the approver saw ...... `approveDraft` compares rev AND
//       draftSha256 against the latest draft, before and after the lock is built; pinned by
//       review-service.test.ts "R4 stale approval refused".
//   - a channel click needs a configured approver, never T2 ...... `approveDraft` (via 'channel');
//       pinned by "R5 channel approver binding" and "R5 T2 never from channel".
//   - T2 specs need an operator ................................. `approveDraft`; pinned by the R5 T2 test.
//   - a weak spec needs an explicit acknowledgement ............. `approveDraft`; pinned by "weak spec
//       needs acknowledge".
//   - the lock is written once, and only for a goal still in the status the caller required ... `SQLiteGoalStore.
//       lockChecks` (INSERT only; `requireStatus` checked in the same IMMEDIATE transaction). `approveDraft`
//       passes 'awaiting_approval', `autoLock` passes 'running' (the status the runner holds while it plans); pinned by "a cancel that lands after the
//       re-check is caught inside the lock transaction", "autoLock: a cancel that lands during buildLock
//       writes no lock", "autoLock: an auto_t0 cancel during buildLock writes no lock", "two concurrent approvals"
//       and packages/wiring/src/__tests__/goal-autolock-runner.test.ts (the real runner into the real service).
//   - a channel deny always cancels the goal ..................... `decideApproval` calls `rejectDraft` with
//       `runUnverified: false` whatever the note says (ruling P18: a free-text modal note is not an
//       authorization signal; run unverified is an explicit web or CLI action); pinned by "P18: a channel
//       deny always cancels, whatever the note says".
//   - a goal is reopened once ........................................ `reopen` (ruling P15, `bad_state`); atomic across
//       processes by the UNIQUE partial index `goal_reviews_one_reopen` in extensions/goal-store/src/schema.ts;
//       pinned by "a second reopen is refused" and "P15: the store refuses a second reopen row".
//   - the built lock is the draft the approver saw, hash-true ..... `lockDraft` (`lock_mismatch`): the payload hash,
//       the payload spec hash vs `draftSha256`, and `built.files` vs `payload.lockedFiles` (path and sha256);
//       pinned by the "lock integrity" tests.
//   - locked-file bytes are the raw bytes the lock hashed ......... `EvidenceStore.putLockedFile` (called only after
//       every re-check passed, so a refused approval stores nothing); pinned there and by "approves the shown draft".
//   - an approval starts no run (P28) ........................... `approveDraft` returns after the lock row, the review
//       row and `review_decided`; `deps.runner` has no resume-after-approval method. Pinned by "approves the shown
//       draft ... starts no run" and "approving again is idempotent". The host sweep `GoalRunner.resumeApproved`
//       starts the goal (extensions/goal-runner __tests__/resume-approved.test.ts).
//   - approving twice is safe ..................................... `approveDraft` on a goal that already has a lock
//       returns it; pinned by "approving again is idempotent".
//   - only a cancel changes a parked goal's status here ......... `GoalRunner.rejectAwaitingApproval` (one conditional
//       UPDATE); "run unverified" is a `reject_checks` review the sweep reads.
//   - every approval is audited before the goal runs ............ `lockDraft` writes the lock, the review row and a
//       `review_decided` event in ONE transaction (`ReviewGoalStore.lockChecksWithDecision`; an auto_t0 one says it
//       weakened approval); pinned by review-service-lock.test.ts "m1", "approves the shown draft" and
//       "autoApprove t0 records auto_t0 and an audit note".
//   - a reopen and a run-unverified decision are one transaction ... `reopen` and `rejectDraft` use
//       `recordReviewDecision` (the latter with `requireStatus: 'awaiting_approval'` and `requireUnlocked`, so a
//       cancel or an approval between the checks and the write records nothing); pinned by review-service-lock.test.ts
//       "m2", "m8" and "m-B".
//   - a deny cancels and records in one transaction ............ `rejectDraft` -> `runner.rejectAwaitingApproval` with a
//       `decision` -> `ReviewGoalStore.cancelWithDecision`; pinned by "m-A", review-store.test.ts and, at the runner seam,
//       goal-runner approval-park.test.ts "GoalRunner.rejectAwaitingApproval with a decision".
//   - auto_t0 approves only a strong T0 agent draft ................ `evaluateApproval`; pinned by "auto_t0 never
//       approves T1, T2 or a weak draft".
//
// Limitations (no enforcer; do not read the guarantees above as stronger):
//   - An approval that commits AFTER a recorded run-unverified decision is not refused: the audit then holds both
//     decisions, and the lock wins (`decisionRecorded` in goal-runner short-circuits on `getLock`), so execution is
//     correct and only the history is contradictory.
//   - Locked files are put into the CAS before `lockChecks`. A crash or a `lockChecks` status refusal
//     (`GoalStatusChangedError`) leaves content-addressed `baseline` rows for a goal with no lock; a losing
//     concurrent approval leaves duplicate rows of the same content on a goal the winner locked. `baseline` is
//     in `KEEP_KINDS` (evidence-store.ts), so `prune` never reclaims these rows. They do not inflate the goal
//     cap: `liveBytes` (evidence-store.ts) counts each content hash once. Nothing reads them without a lock.
//   - A card id carries 12 hex chars of the draft hash. The full hash is compared against what the
//     approver was shown only for the web (the card sends the whole hash). CLI and slash bind to the rev
//     and an 8+ hex prefix in `approveShownDraft` (apps/ethos/src/lib/goal-checks.ts; pinned by
//     goals-command.test.ts "binds to the shown rev and hash") and then hand this service the store's own
//     rev and hash, so `approveDraft`'s comparison there is the store against itself.
//   - `decideReview` / `markReviewStarted` (needs_review) are in review-decide.ts, which has its own guarantees.

import type {
  ApprovalDecisionEvent,
  ApprovalTier,
  Goal,
  GoalCheckDraft,
  GoalCheckLock,
  GoalReviewRecord,
  GoalReviewRowVia,
  GoalReviewVia,
  GoalStatus,
  GoalStore,
  GoalVerificationStore,
  LockPayload,
} from '@ethosagent/types';
import { canonicalJson, sha256Hex } from './canonical';
import type { EvidenceStore } from './evidence-store';
import {
  decideReview,
  markReviewStarted,
  type ReviewDecisionInput,
  type ReviewFinishResult,
} from './review-decide';
import { type ReviewErrorCode, ReviewServiceError } from './review-error';
import { checkStrength } from './spec';
import { classifyTier } from './tier';

export interface BuiltLock {
  payload: LockPayload;
  sha256: string;
  /**
   * The bytes of each locked file, read from the workspace through the sandbox's `readFiles`. They
   * must be exactly `payload.lockedFiles`: same paths, each hashing to its `sha256`.
   */
  files: ReadonlyArray<{ path: string; text: string }>;
}

/** The store as this service needs it: decisions are written with their audit event in one transaction. */
export type ReviewStore = GoalStore &
  Omit<GoalVerificationStore, 'lockChecks'> & {
    /** `ReviewGoalStore.recordReviewDecision`: a review row and its `review_decided` event in one transaction. */
    recordReviewDecision(
      goalId: string,
      attemptN: number | null,
      r: GoalReviewRecord,
      payload: Record<string, unknown>,
      opts?: { requireStatus?: GoalStatus; requireUnlocked?: boolean },
    ): void;
    /** `ReviewGoalStore.lockChecksWithDecision`: the lock, the approval row and its event in one transaction. */
    lockChecksWithDecision(
      lock: Omit<GoalCheckLock, 'approvedAt'>,
      opts: { requireStatus?: GoalStatus },
      r: GoalReviewRecord,
      payload: Record<string, unknown>,
    ): GoalCheckLock;
  };

export interface GoalReviewServiceDeps {
  store: ReviewStore;
  runner: {
    /** With `decision`, the cancel and the deny's audit commit together (`ReviewGoalStore.cancelWithDecision`). */
    rejectAwaitingApproval(
      id: string,
      opts: {
        runUnverified: boolean;
        decision?: {
          attemptN: number | null;
          record: GoalReviewRecord;
          payload: Record<string, unknown>;
        };
      },
    ): Promise<boolean>;
    /** `GoalRunner.finishReview`: the one write that ends a `needs_review` goal; null when it was not in review, 'unsupported' when the store cannot decide a review at all. */
    finishReview(
      id: string,
      d: { kind: 'accept' | 'reject' | 'exhaust'; note: string; actor?: string },
    ): ReviewFinishResult;
  };
  evidence: EvidenceStore;
  buildLock: (goal: Goal, draft: GoalCheckDraft) => Promise<BuiltLock>;
  channelApprovers: (platform: string) => ReadonlySet<string>;
  autoApprove: 'never' | 't0';
}

export interface ApproveDraftInput {
  goalId: string;
  rev: number;
  draftSha256: string;
  actor: string;
  via: 'web' | 'cli' | 'channel' | 'creator';
  operator: boolean;
  acknowledgeWeak: boolean;
  platform?: string;
  /**
   * The review ROW's `via` (and the `review_decided` event's) when it differs from the lock's: `mission_yolo` for a
   * YOLO mission's own lock (`createGoalChecksApprover`, packages/wiring). The lock keeps `via`
   * (`goal_check_locks.approved_via` has a SQL CHECK). Pinned by review-service.test.ts "rowVia".
   */
  rowVia?: 'mission_yolo';
}

export interface ApprovalEvaluation {
  tier: ApprovalTier;
  /** At least one strong check. */
  strong: boolean;
  /**
   * Who must approve: `creator` (its author, T0/T1), `auto` (nobody: `autoApprove: 't0'` on a strong
   * T0 agent draft) or `person`.
   */
  needs: 'person' | 'auto' | 'creator';
}

/**
 * The one place that decides who may approve a draft. Pure; `needsApproval`, `autoLock` and
 * `approveDraft` all read it. Pinned by "evaluateApproval decides who may approve" and the autoLock tests.
 */
export function evaluateApproval(
  draft: Pick<GoalCheckDraft, 'spec' | 'draftedBy'>,
  autoApprove: 'never' | 't0',
): ApprovalEvaluation {
  const tier = classifyTier(draft.spec);
  const strong = draft.spec.checks.some((c) => checkStrength(c) === 'strong');
  if (draft.draftedBy === 'creator' && tier !== 'T2') return { tier, strong, needs: 'creator' };
  if (autoApprove === 't0' && draft.draftedBy === 'agent' && tier === 'T0' && strong) {
    return { tier, strong, needs: 'auto' };
  }
  return { tier, strong, needs: 'person' };
}

/** Every goal-checks card id starts with this; the gateway routes on it so such ids never reach the tool-approval coordinator. */
export const GOAL_CHECKS_CARD_PREFIX = 'goal-checks:';
const CARD_PREFIX = GOAL_CHECKS_CARD_PREFIX;

const SHA_PREFIX_LEN = 12;

/** SQLite's duplicate-reopen failure: the UNIQUE partial index `goal_reviews_one_reopen`, recognised by its message `UNIQUE constraint failed: goal_reviews.goal_id` (the errcode is not checked). It is the only UNIQUE index on `goal_reviews`, so nothing else matches. */
function isDuplicateReopen(err: unknown): boolean {
  return (
    err instanceof Error && /UNIQUE constraint failed: goal_reviews\.goal_id/.test(err.message)
  );
}

function sameDraft(a: GoalCheckDraft, b: { rev: number; draftSha256: string }): boolean {
  return a.rev === b.rev && a.draftSha256 === b.draftSha256;
}

interface LockMeta {
  actor: string;
  via: GoalReviewVia;
  /** The review row's and event's `via`; absent: `via`. */
  rowVia?: GoalReviewRowVia;
  note: string;
  /** Status the goal must still have when the lock is written: 'awaiting_approval' (parked) or 'running' (autoLock). */
  requireStatus?: GoalStatus;
  autoApprove?: 't0';
}

export class GoalReviewService {
  constructor(private readonly deps: GoalReviewServiceDeps) {}

  private parked(goalId: string): Goal {
    const goal = this.deps.store.get(goalId);
    if (!goal) throw new ReviewServiceError('not_found', `goal ${goalId} not found`);
    if (goal.status !== 'awaiting_approval') {
      throw new ReviewServiceError(
        'bad_state',
        `goal ${goalId} is ${goal.status}, not awaiting_approval`,
      );
    }
    return goal;
  }

  private latestDraft(goalId: string): GoalCheckDraft {
    const draft = this.deps.store.latestDraft(goalId);
    if (!draft) throw new ReviewServiceError('not_found', `goal ${goalId} has no drafted checks`);
    return draft;
  }

  /** Approve the drafted checks the approver saw and lock them. The goal is resumed by a host sweep (P28), not here. */
  async approveDraft(i: ApproveDraftInput): Promise<GoalCheckLock> {
    const goal = this.parked(i.goalId);
    const draft = this.latestDraft(i.goalId);
    // R4: the approver approves the draft they were shown, nothing newer.
    if (!sameDraft(draft, i)) {
      throw new ReviewServiceError(
        'conflict',
        `draft changed: latest is rev ${draft.rev}, the approval was for rev ${i.rev}`,
      );
    }
    const evaluation = evaluateApproval(draft, this.deps.autoApprove);
    this.checkActor(i, evaluation);

    // A previous approval already locked the goal: return that lock, never lock twice.
    const existing = this.deps.store.getLock(goal.id);
    const lock =
      existing ??
      (await this.lockDraft(goal, draft, evaluation, {
        actor: i.actor,
        via: i.via,
        ...(i.rowVia ? { rowVia: i.rowVia } : {}),
        note: '',
        requireStatus: 'awaiting_approval',
      }));
    if (existing && sha256Hex(canonicalJson(existing.payload.spec)) !== draft.draftSha256) {
      throw new ReviewServiceError(
        'lock_mismatch',
        'the existing lock is not for the latest draft',
      );
    }
    // P28: the decision is recorded, not executed. The goal stays `awaiting_approval` with its lock until a
    // long-lived host's sweep (`GoalRunner.resumeApproved`) starts it, so a short-lived CLI never owns a run.
    return lock;
  }

  private checkActor(i: ApproveDraftInput, evaluation: ApprovalEvaluation): void {
    if (i.via === 'channel') {
      // R5: a card is never enough for T2, whoever clicks it.
      if (evaluation.tier === 'T2') {
        throw new ReviewServiceError(
          'forbidden',
          'T2 checks cannot be approved from a channel; use the web or CLI',
        );
      }
      const approvers = i.platform ? this.deps.channelApprovers(i.platform) : new Set<string>();
      if (!approvers.has(i.actor)) {
        throw new ReviewServiceError(
          'forbidden',
          `${i.actor} is not a configured approver${i.platform ? ` on ${i.platform}` : ''}`,
        );
      }
    }
    if (evaluation.tier === 'T2' && !i.operator) {
      throw new ReviewServiceError('forbidden', 'T2 checks need an operator to approve them');
    }
    if (!evaluation.strong && !i.acknowledgeWeak) {
      throw new ReviewServiceError(
        'weak_spec',
        'the spec has no strong check; acknowledge the weak spec to approve it',
      );
    }
  }

  /**
   * Build, verify and write the lock, then audit it. Order matters: everything that can refuse runs
   * before the first byte is stored, and the review row and `review_decided` event exist before the
   * goal runs.
   */
  private async lockDraft(
    goal: Goal,
    draft: GoalCheckDraft,
    evaluation: ApprovalEvaluation,
    meta: LockMeta,
  ): Promise<GoalCheckLock> {
    const { store, evidence } = this.deps;
    const built = await this.deps.buildLock(goal, draft);
    this.verifyBuilt(built, goal, draft, evaluation);

    // Building the lock awaited the workspace: the draft may have moved, or the goal been rejected.
    const after = this.latestDraft(goal.id);
    if (!sameDraft(after, draft)) {
      throw new ReviewServiceError(
        'conflict',
        `draft changed while locking: latest is now rev ${after.rev}`,
      );
    }
    if (meta.requireStatus) {
      const status = store.get(goal.id)?.status;
      if (status !== meta.requireStatus) {
        throw new ReviewServiceError(
          'bad_state',
          `goal ${goal.id} is ${status}, not ${meta.requireStatus}`,
        );
      }
    }

    await Promise.all(
      built.payload.lockedFiles.map((f, n) =>
        evidence.putLockedFile({
          goalId: goal.id,
          path: f.path,
          text: built.files[n]?.text ?? '',
          sha256: f.sha256,
        }),
      ),
    );

    let lock: GoalCheckLock;
    try {
      // Lock, approval row and `review_decided` event are one transaction (`lockChecksWithDecision`; pinned by
      // review-service-lock.test.ts "m1"): no lock exists without its audit trail.
      lock = store.lockChecksWithDecision(
        {
          goalId: goal.id,
          payload: built.payload,
          payloadSha256: built.sha256,
          approvedBy: meta.actor,
          approvedVia: meta.via,
          tier: evaluation.tier,
        },
        meta.requireStatus ? { requireStatus: meta.requireStatus } : {},
        {
          kind: 'approve_checks',
          note: meta.note,
          decidedBy: meta.actor,
          via: meta.rowVia ?? meta.via,
        },
        {
          kind: 'approve_checks',
          via: meta.rowVia ?? meta.via,
          actor: meta.actor,
          tier: evaluation.tier,
          ...(meta.autoApprove ? { autoApprove: meta.autoApprove } : {}),
          ...(meta.note ? { note: meta.note } : {}),
        },
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'GoalAlreadyLockedError') {
        throw new ReviewServiceError('conflict', 'the checks were locked by another approval');
      }
      if (err instanceof Error && 'code' in err && err.code === 'goal_status_changed') {
        throw new ReviewServiceError('bad_state', err.message);
      }
      throw err;
    }
    return lock;
  }

  /** The lock is only as good as what built it: refuse any payload that is not the draft the approver saw. */
  private verifyBuilt(
    built: BuiltLock,
    goal: Goal,
    draft: GoalCheckDraft,
    evaluation: ApprovalEvaluation,
  ): void {
    const refuse = (why: string): never => {
      throw new ReviewServiceError('lock_mismatch', `the built lock is not valid: ${why}`);
    };
    const { payload } = built;
    if (payload.goalId !== goal.id) refuse('it is for another goal');
    if (payload.tier !== evaluation.tier) refuse('its tier differs from the draft');
    if (sha256Hex(canonicalJson(payload)) !== built.sha256) refuse('its hash does not match');
    if (sha256Hex(canonicalJson(payload.spec)) !== draft.draftSha256) {
      refuse('its spec is not the approved draft');
    }
    const want = payload.lockedFiles;
    if (
      built.files.length !== want.length ||
      want.some(
        (f, n) =>
          built.files[n]?.path !== f.path || sha256Hex(built.files[n]?.text ?? '') !== f.sha256,
      )
    ) {
      refuse('its files are not payload.lockedFiles (path and sha256)');
    }
  }

  /**
   * Lock the latest draft without a human step, where `evaluateApproval` allows it: a creator-authored
   * draft (T0/T1, `via: 'creator'`) or a strong T0 agent draft under `autoApprove: 't0'`. The goal is
   * never parked and not resumed here; the runner carries on to attempt 1. False when a person must
   * decide; errors propagate (the runner then parks the goal).
   */
  async autoLock(goalId: string): Promise<boolean> {
    const { store } = this.deps;
    const goal = store.get(goalId);
    const draft = store.latestDraft(goalId);
    if (!goal || !draft) return false;
    if (store.getLock(goalId)) return true;
    const evaluation = evaluateApproval(draft, this.deps.autoApprove);
    if (evaluation.needs === 'person') return false;

    if (evaluation.needs === 'creator') {
      // The author wrote these checks and asked for them: authoring is the acknowledgement.
      await this.lockDraft(goal, draft, evaluation, {
        actor: goal.userId,
        via: 'creator',
        requireStatus: 'running',
        note: `creator-authored checks, approved at creation${
          evaluation.strong ? '' : '; weak spec auto-acknowledged by authoring'
        }`,
      });
    } else {
      await this.lockDraft(goal, draft, evaluation, {
        actor: 'auto_t0',
        via: 'auto_t0',
        requireStatus: 'running',
        autoApprove: 't0',
        note: 'auto-approved: goals.verifier.autoApprove=t0 weakened approval for this goal; no person reviewed the drafted checks',
      });
    }
    return true;
  }

  /**
   * Reject the drafted checks. `runUnverified` records the decision and leaves the goal parked: the host
   * sweep resumes it without a lock (it completes `unverified`, P28). Otherwise the goal is cancelled, by
   * the runner, conditional on the goal still being parked; nothing is recorded when it was not.
   */
  async rejectDraft(i: {
    goalId: string;
    reason: string;
    runUnverified: boolean;
    actor: string;
    /** `mission_yolo`: a YOLO mission's `checks_redraft` (`createGoalChecksApprover.rejectParked`, packages/wiring). */
    via: 'web' | 'cli' | 'channel' | 'mission_yolo';
  }): Promise<Goal> {
    const { store, runner } = this.deps;
    this.parked(i.goalId);
    // A locked goal was approved: running it "unverified" would contradict its own lock.
    if (i.runUnverified && store.getLock(i.goalId)) {
      throw new ReviewServiceError('bad_state', 'the checks are already locked; approve to resume');
    }
    // Row and event are one transaction with the write that settles the goal. A deny: the runner's conditional cancel
    // and the audit commit together (`ReviewGoalStore.cancelWithDecision`). Run unverified: `recordReviewDecision`,
    // re-checking the park AND the lock inside it. The event is what a host sweep orders against the park by seq
    // (goal-runner `decisionRecorded`). Pins: review-service-lock.test.ts "m-A", "m-B", "m8".
    const record = {
      kind: 'reject_checks',
      note: i.reason,
      decidedBy: i.actor,
      via: i.via,
    } as const;
    const payload = {
      kind: 'reject_checks',
      via: i.via,
      actor: i.actor,
      runUnverified: i.runUnverified,
    };
    try {
      if (i.runUnverified) {
        store.recordReviewDecision(i.goalId, null, record, payload, {
          requireStatus: 'awaiting_approval',
          requireUnlocked: true,
        });
      } else if (
        !(await runner.rejectAwaitingApproval(i.goalId, {
          runUnverified: false,
          decision: { attemptN: null, record, payload },
        }))
      ) {
        throw new ReviewServiceError(
          'bad_state',
          `goal ${i.goalId} is no longer awaiting approval`,
        );
      }
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'goal_status_changed') {
        throw new ReviewServiceError('bad_state', err.message);
      }
      if (err instanceof Error && err.name === 'GoalAlreadyLockedError') {
        throw new ReviewServiceError(
          'bad_state',
          'the checks are already locked; approve to resume',
        );
      }
      throw err;
    }
    const goal = store.get(i.goalId);
    if (!goal) throw new ReviewServiceError('not_found', `goal ${i.goalId} not found`);
    return goal;
  }

  /**
   * Channel entry: a card click for `goal-checks:<goalId>:<rev>:<sha12>`. Refusals come back as
   * `{ ok: false, reason }` for the adapter to print on the card; nothing is locked on a refusal.
   */
  async decideApproval(
    event: ApprovalDecisionEvent & { platform: string },
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const parsed = parseGoalCardId(event.approvalId);
    if (!parsed) return { ok: false, reason: 'not a goal-checks approval id' };
    try {
      const draft = this.latestDraft(parsed.goalId);
      if (draft.rev !== parsed.rev || !draft.draftSha256.startsWith(parsed.sha12)) {
        throw new ReviewServiceError('conflict', 'these checks changed since the card was posted');
      }
      if (event.decision === 'deny') {
        if (!this.deps.channelApprovers(event.platform).has(event.decidedBy)) {
          throw new ReviewServiceError(
            'forbidden',
            `${event.decidedBy} is not a configured approver`,
          );
        }
        await this.rejectDraft({
          goalId: parsed.goalId,
          reason: event.note?.trim() || `denied in ${event.platform} by ${event.decidedBy}`,
          runUnverified: false,
          actor: event.decidedBy,
          via: 'channel',
        });
        return { ok: true };
      }
      await this.approveDraft({
        goalId: parsed.goalId,
        rev: draft.rev,
        draftSha256: draft.draftSha256,
        actor: event.decidedBy,
        via: 'channel',
        operator: false,
        acknowledgeWeak: false,
        platform: event.platform,
      });
      return { ok: true };
    } catch (err) {
      if (err instanceof ReviewServiceError) return { ok: false, reason: err.message };
      throw err;
    }
  }

  /**
   * A person says a completed goal was not actually done (the false-done signal). Records the
   * `reopen` review and a `review_decided` event; the goal stays `completed`, because the false-done
   * rate is reopen events over completed goals. Only a completed goal can be reopened.
   */
  reopen(i: {
    goalId: string;
    reason: string;
    actor: string;
    via?: 'web' | 'cli' | 'channel';
  }): Goal {
    const { store } = this.deps;
    const goal = store.get(i.goalId);
    if (!goal) throw new ReviewServiceError('not_found', `goal ${i.goalId} not found`);
    if (goal.status !== 'completed') {
      throw new ReviewServiceError(
        'bad_state',
        `goal ${i.goalId} is ${goal.status}, not completed`,
      );
    }
    // P15: once per goal, so the false-done rate (reopen events over completed goals) counts a goal once.
    if (store.listReviews(i.goalId).some((r) => r.kind === 'reopen')) {
      throw new ReviewServiceError('bad_state', `goal ${i.goalId} was already reopened`);
    }
    try {
      store.recordReviewDecision(
        i.goalId,
        null,
        { kind: 'reopen', note: i.reason, decidedBy: i.actor, via: i.via ?? 'web' },
        {
          kind: 'reopen',
          actor: i.actor,
          reason: i.reason,
          verificationLevel: goal.verificationLevel ?? null,
        },
      );
    } catch (err) {
      // A concurrent reopen won the unique index `goal_reviews_one_reopen` after the check above.
      if (isDuplicateReopen(err)) {
        throw new ReviewServiceError('bad_state', `goal ${i.goalId} was already reopened`);
      }
      throw err;
    }
    return goal;
  }

  /**
   * A person's accept, reject or retry of a goal in `needs_review` (web and CLI only: a channel never decides a
   * review, D4 carry). Records the decision; the goal's status is written by the runner (review-decide.ts).
   */
  async decideReview(i: ReviewDecisionInput): Promise<Goal> {
    return decideReview(
      {
        store: this.deps.store,
        evidence: this.deps.evidence,
        runner: this.deps.runner,
        fail: (code, message) => new ReviewServiceError(code, message),
      },
      i,
    );
  }

  /** The first look at a review is recorded once, for the review-minutes metric. */
  markReviewStarted(goalId: string, actor: string): void {
    markReviewStarted(this.deps.store, goalId, actor);
  }
}

/** The card id a channel adapter posts: `goal-checks:<goalId>:<rev>:<sha12>`. */
export function goalChecksCardId(goalId: string, draft: GoalCheckDraft): string {
  return `${CARD_PREFIX}${goalId}:${draft.rev}:${draft.draftSha256.slice(0, SHA_PREFIX_LEN)}`;
}

/** The inverse of `goalChecksCardId`; null for anything that is not a well-formed goal-checks card id. */
export function parseGoalCardId(id: string): { goalId: string; rev: number; sha12: string } | null {
  if (!id.startsWith(CARD_PREFIX)) return null;
  const parts = id.slice(CARD_PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  const [goalId, revText, sha12] = parts;
  const rev = Number(revText);
  if (!goalId || sha12?.length !== SHA_PREFIX_LEN || !Number.isInteger(rev) || rev < 1) return null;
  return { goalId, rev, sha12 };
}

export { type ReviewErrorCode, ReviewServiceError };
