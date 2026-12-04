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
//   - approval acts on a goal that is still parked .............. `approveDraft` / `rejectDraft` check
//       `awaiting_approval`, and the resume itself is the atomic claim
//       `LeasedGoalStore.resumeAwaitingApproval`; a reject that raced an approve cannot lock a goal
//       that already runs (the status is re-read right before `lockChecks`).
//   - the lock is written once ................................... `SQLiteGoalStore.lockChecks`.
//   - an auto-approval says it weakened approval ................. `autoApprove` writes the review
//       note and a `review_decided` event; pinned by "autoApprove t0 records auto_t0 and an audit note".
//
// Limitations (no enforcer; do not read the guarantees above as stronger):
//   - Across processes the status re-check before `lockChecks` and `lockChecks` itself are two
//     statements, not one transaction. The window is closed in-process (both run in one tick) but not
//     against a second process rejecting at that exact moment.
//   - Locked-file bytes go through `EvidenceStore.put`, which redacts secrets. A file that contains
//     a secret-shaped string is stored altered, so its CAS hash differs from `lockedFiles[].sha256`
//     and staging (D3) will report a lock violation for it. Binary files are refused by `put`.
//   - `decideReview` (needs_review) and `reopen` land with the review flow (Task E2); they are not here.
import type {
  ApprovalDecisionEvent,
  ApprovalTier,
  Goal,
  GoalCheckDraft,
  GoalCheckLock,
  GoalReviewVia,
  GoalStore,
  GoalVerificationStore,
  LockPayload,
} from '@ethosagent/types';
import type { EvidenceStore } from './evidence-store';
import { checkStrength } from './spec';
import { classifyTier } from './tier';

export type ReviewErrorCode = 'conflict' | 'weak_spec' | 'forbidden' | 'not_found' | 'bad_state';

/** Base of the typed refusals below; carries a stable `code` for the surfaces to map to a status. */
export class ReviewServiceError extends Error {
  constructor(
    readonly code: ReviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReviewServiceError';
  }
}

/** The approver saw a draft that is no longer the latest (R4). */
export class ConflictError extends ReviewServiceError {
  constructor(message: string) {
    super('conflict', message);
    this.name = 'ConflictError';
  }
}

/** A spec with no strong check was approved without the acknowledgement. */
export class WeakSpecError extends ReviewServiceError {
  constructor(message = 'the spec has no strong check; acknowledge the weak spec to approve it') {
    super('weak_spec', message);
    this.name = 'WeakSpecError';
  }
}

/** The actor may not approve this draft (tier or channel binding). */
export class ForbiddenError extends ReviewServiceError {
  constructor(message: string) {
    super('forbidden', message);
    this.name = 'ForbiddenError';
  }
}

export interface BuiltLock {
  payload: LockPayload;
  sha256: string;
  /**
   * The bytes of each locked file, read from the workspace through the sandbox's `readFiles`.
   * Each one is put into the evidence CAS (kind `baseline`) so prune can never delete it.
   */
  files?: ReadonlyArray<{ path: string; text: string }>;
}

export interface GoalReviewServiceDeps {
  store: GoalStore & GoalVerificationStore;
  runner: {
    resumeAfterApproval(id: string): Promise<boolean>;
    resume(id: string): Promise<boolean>;
    steer(id: string, m: string): boolean;
  };
  evidence: EvidenceStore;
  buildLock: (goal: Goal, draft: GoalCheckDraft) => Promise<BuiltLock>;
  channelApprovers: (platform: string) => ReadonlySet<string>;
  autoApprove: 'never' | 't0';
  now?: () => number;
  /** Receives a failure of the fire-and-forget resume that `rejectDraft` starts. */
  onError?: (err: unknown) => void;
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
}

const CARD_PREFIX = 'goal-checks:';

function hasStrongCheck(draft: GoalCheckDraft): boolean {
  return draft.spec.checks.some((c) => checkStrength(c) === 'strong');
}

export class GoalReviewService {
  constructor(private readonly deps: GoalReviewServiceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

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

  /** Approve the drafted checks the approver saw, lock them, and resume the goal. */
  async approveDraft(i: ApproveDraftInput): Promise<GoalCheckLock> {
    return this.approve(i, { note: '' });
  }

  private async approve(
    i: Omit<ApproveDraftInput, 'via'> & { via: GoalReviewVia },
    opts: { note: string },
  ): Promise<GoalCheckLock> {
    const { store } = this.deps;
    const goal = this.parked(i.goalId);
    const draft = this.latestDraft(i.goalId);
    // R4: the approver approves the draft they were shown, nothing newer.
    if (draft.rev !== i.rev || draft.draftSha256 !== i.draftSha256) {
      throw new ConflictError(
        `draft changed: latest is rev ${draft.rev}, the approval was for rev ${i.rev}`,
      );
    }
    const tier: ApprovalTier = classifyTier(draft.spec);

    if (i.via === 'channel') {
      // R5: a card is never enough for T2, whoever clicks it.
      if (tier === 'T2') {
        throw new ForbiddenError('T2 checks cannot be approved from a channel; use the web or CLI');
      }
      const approvers = i.platform ? this.deps.channelApprovers(i.platform) : new Set<string>();
      if (!approvers.has(i.actor)) {
        throw new ForbiddenError(
          `${i.actor} is not a configured approver${i.platform ? ` on ${i.platform}` : ''}`,
        );
      }
    }
    if (tier === 'T2' && !i.operator) {
      throw new ForbiddenError('T2 checks need an operator to approve them');
    }
    if (!hasStrongCheck(draft) && !i.acknowledgeWeak) throw new WeakSpecError();

    const built = await this.deps.buildLock(goal, draft);
    if (built.payload.tier !== tier || built.payload.goalId !== goal.id) {
      throw new ConflictError('the built lock does not match the draft');
    }
    for (const file of built.files ?? []) {
      await this.deps.evidence.put({
        goalId: goal.id,
        attemptN: null,
        criterionId: null,
        kind: 'baseline',
        producer: 'runner',
        mime: 'text/plain',
        text: file.text,
      });
    }

    // Building the lock awaited the workspace: the draft may have moved, or the goal been rejected.
    const after = this.latestDraft(i.goalId);
    if (after.rev !== draft.rev || after.draftSha256 !== draft.draftSha256) {
      throw new ConflictError(`draft changed while locking: latest is now rev ${after.rev}`);
    }
    this.parked(i.goalId);

    const lock = store.lockChecks({
      goalId: goal.id,
      payload: built.payload,
      payloadSha256: built.sha256,
      approvedBy: i.actor,
      approvedVia: i.via,
      tier,
    });
    store.recordReview(goal.id, null, {
      kind: 'approve_checks',
      note: opts.note,
      decidedBy: i.actor,
      via: i.via,
    });
    await this.deps.runner.resumeAfterApproval(goal.id);
    return lock;
  }

  /**
   * Approve without a human click, where the rules allow it: a creator-authored draft (T0 or T1)
   * is approved by its author (`via: 'creator'`); an agent draft is approved only under
   * `autoApprove: 't0'`, only at T0 and only when it has a strong check. Returns null when the
   * goal must wait for a person. T2 never auto-approves.
   */
  async autoApprove(goalId: string): Promise<GoalCheckLock | null> {
    const goal = this.deps.store.get(goalId);
    if (goal?.status !== 'awaiting_approval') return null;
    const draft = this.deps.store.latestDraft(goalId);
    if (!draft) return null;
    const tier = classifyTier(draft.spec);
    if (tier === 'T2') return null;

    if (draft.draftedBy === 'creator') {
      // The author wrote these checks and asked for them: authoring is the acknowledgement.
      return this.approve(
        {
          goalId,
          rev: draft.rev,
          draftSha256: draft.draftSha256,
          actor: goal.userId,
          via: 'creator',
          operator: false,
          acknowledgeWeak: true,
        },
        { note: 'creator-authored checks, approved at creation' },
      );
    }
    if (this.deps.autoApprove === 't0' && tier === 'T0' && hasStrongCheck(draft)) {
      const note =
        'auto-approved: goals.verifier.autoApprove=t0 weakened approval for this goal; no person reviewed the drafted checks';
      const lock = await this.approve(
        {
          goalId,
          rev: draft.rev,
          draftSha256: draft.draftSha256,
          actor: 'auto_t0',
          via: 'auto_t0',
          operator: false,
          acknowledgeWeak: false,
        },
        { note },
      );
      this.deps.store.appendEvent(goalId, 'review_decided', {
        kind: 'approve_checks',
        via: 'auto_t0',
        autoApprove: 't0',
        note,
      });
      return lock;
    }
    return null;
  }

  /**
   * Reject the drafted checks. `runUnverified` resumes the goal without a lock (it completes
   * `unverified`); otherwise the goal is cancelled.
   */
  rejectDraft(i: {
    goalId: string;
    reason: string;
    runUnverified: boolean;
    actor: string;
    via: 'web' | 'cli' | 'channel';
  }): Goal {
    const { store, runner } = this.deps;
    this.parked(i.goalId);
    store.recordReview(i.goalId, null, {
      kind: 'reject_checks',
      note: i.reason,
      decidedBy: i.actor,
      via: i.via,
    });
    if (i.runUnverified) {
      runner.resumeAfterApproval(i.goalId).catch((err: unknown) => this.deps.onError?.(err));
    } else {
      store.updateStatus(i.goalId, 'cancelled', { completedAt: this.now() });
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
    const parsed = parseCardId(event.approvalId);
    if (!parsed) return { ok: false, reason: 'not a goal-checks approval id' };
    try {
      const draft = this.latestDraft(parsed.goalId);
      if (draft.rev !== parsed.rev || !draft.draftSha256.startsWith(parsed.sha12)) {
        throw new ConflictError('these checks changed since the card was posted');
      }
      if (event.decision === 'deny') {
        if (!this.deps.channelApprovers(event.platform).has(event.decidedBy)) {
          throw new ForbiddenError(`${event.decidedBy} is not a configured approver`);
        }
        this.rejectDraft({
          goalId: parsed.goalId,
          reason: event.note ?? 'rejected from a channel card',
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
}

/** The card id a channel adapter posts: `goal-checks:<goalId>:<rev>:<sha12>`. */
export function goalChecksCardId(goalId: string, draft: GoalCheckDraft): string {
  return `${CARD_PREFIX}${goalId}:${draft.rev}:${draft.draftSha256.slice(0, 12)}`;
}

function parseCardId(id: string): { goalId: string; rev: number; sha12: string } | null {
  if (!id.startsWith(CARD_PREFIX)) return null;
  const parts = id.slice(CARD_PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  const [goalId, revText, sha12] = parts;
  const rev = Number(revText);
  if (!goalId || !sha12 || !Number.isInteger(rev) || rev < 1) return null;
  return { goalId, rev, sha12 };
}
