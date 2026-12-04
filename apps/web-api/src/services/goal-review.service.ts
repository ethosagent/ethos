import type {
  ApprovalTier,
  Goal,
  GoalCheckDraft,
  GoalCheckLock,
  GoalStore,
  GoalVerificationStore,
  VerifierSpec,
} from '@ethosagent/types';
import {
  canonicalJson,
  checkStrength,
  evaluateApproval,
  type ReviewErrorCode,
  ReviewServiceError,
  sha256Hex,
  validateCheckSpec,
} from '@ethosagent/wiring';

// The web face of the one human-decision service (`GoalReviewService`, extensions/goal-verifier).
// It adds no decision of its own: approve and reject forward to the injected review service, `edit`
// writes a new operator draft, `get` assembles the approval card's data. D4 composes the real
// review service and hands it in; this file never constructs one.
//
// What this file guarantees, and what enforces it (project rule 12):
//   - every refusal of the review service reaches the wire as one status ... `REVIEW_ERROR_HTTP`, the
//       only mapping in this surface; pinned by goal-review.service.test.ts "approve maps ...".
//   - the approver approves the draft they were shown ................... `approve` forwards the
//       `rev` and `draftSha256` the card carried; the comparison itself is `GoalReviewService.approveDraft`.
//   - a spec edited here is validated like an agent's ................... `edit` calls `validateCheckSpec`
//       (the same validator `goal_propose_checks` uses); pinned by "refuses an invalid spec".
//   - an edit cannot reach a parked-and-locked or running goal .......... `edit` checks status and lock
//       first; pinned by "refuses once the goal is not parked, and once it is locked".
//
// Limitations (no enforcer):
//   - `operator: true` is hard-coded because the goals namespace is not in `SCOPE_MAP`
//     (middleware/dual-auth.ts), so a bearer key is refused as an experimental namespace; no
//     goals-specific test pins that.

/** Wire status for each review-service refusal. The single place a `ReviewErrorCode` becomes HTTP. */
export const REVIEW_ERROR_HTTP: Record<
  ReviewErrorCode,
  { orpcCode: ReviewOrpcCode; status: number }
> = {
  conflict: { orpcCode: 'CONFLICT', status: 409 },
  bad_state: { orpcCode: 'CONFLICT', status: 409 },
  lock_mismatch: { orpcCode: 'CONFLICT', status: 409 },
  resume_failed: { orpcCode: 'CONFLICT', status: 409 },
  forbidden: { orpcCode: 'FORBIDDEN', status: 403 },
  weak_spec: { orpcCode: 'UNPROCESSABLE_CONTENT', status: 422 },
  not_found: { orpcCode: 'NOT_FOUND', status: 404 },
};

export type ReviewOrpcCode =
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'UNPROCESSABLE_CONTENT'
  | 'NOT_FOUND'
  | 'BAD_REQUEST';

/** A refusal with its wire status; `rpc/goals.ts` turns it into an `ORPCError` and nothing else. */
export class GoalReviewApiError extends Error {
  constructor(
    readonly orpcCode: ReviewOrpcCode,
    readonly status: number,
    message: string,
    readonly reviewCode?: ReviewErrorCode,
    readonly issues?: ReadonlyArray<{ path: string; message: string }>,
  ) {
    super(message);
    this.name = 'GoalReviewApiError';
  }
}

/** The two review-service calls the web makes; `GoalReviewService` satisfies it structurally. */
export interface GoalReviewPort {
  approveDraft(i: {
    goalId: string;
    rev: number;
    draftSha256: string;
    actor: string;
    via: 'web';
    operator: boolean;
    acknowledgeWeak: boolean;
  }): Promise<GoalCheckLock>;
  rejectDraft(i: {
    goalId: string;
    reason: string;
    runUnverified: boolean;
    actor: string;
    via: 'web';
  }): Promise<Goal>;
}

export interface GoalReviewWebDeps {
  store: Pick<GoalStore, 'get'> &
    Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'saveDraft'>;
  review: GoalReviewPort;
  /** Docker reachable now (`DockerBackend.isAvailable`). Without it, sandboxed checks are unverifiable. */
  dockerAvailable: () => Promise<boolean>;
  /** Ids of checks that already pass on the untouched workspace (the baseline run); none until D4 supplies it. */
  alreadyPassing?: (goalId: string) => readonly string[];
  /** SQL drivers the deployment has an image for (`validateCheckSpec`). */
  configuredDrivers: () => ReadonlySet<string>;
}

export interface ChecksView {
  draft: GoalCheckDraft | null;
  lock: GoalCheckLock | null;
  tier: ApprovalTier;
  /** Strength of each check in `draft`, by id. */
  strengths: Record<string, 'strong' | 'weak'>;
  /** `weak_spec`, `docker_unavailable`, `already_passing:<checkId>`. */
  warnings: string[];
}

const WEB_ACTOR = 'web';

export class GoalReviewWebService {
  constructor(private readonly deps: GoalReviewWebDeps) {}

  private goal(id: string): Goal {
    const goal = this.deps.store.get(id);
    if (!goal) throw new GoalReviewApiError('NOT_FOUND', 404, `goal ${id} not found`, 'not_found');
    return goal;
  }

  /** Run a review-service call, turning its refusals into wire errors. Anything else propagates. */
  private async mapped<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof ReviewServiceError) {
        const http = REVIEW_ERROR_HTTP[err.code];
        throw new GoalReviewApiError(http.orpcCode, http.status, err.message, err.code);
      }
      throw err;
    }
  }

  async get(id: string): Promise<ChecksView> {
    this.goal(id);
    const draft = this.deps.store.latestDraft(id);
    const lock = this.deps.store.getLock(id);
    if (!draft) return { draft: null, lock, tier: lock?.tier ?? 'T0', strengths: {}, warnings: [] };
    const evaluation = evaluateApproval(draft, 'never');
    const warnings: string[] = [];
    if (!evaluation.strong) warnings.push('weak_spec');
    // Every kind but `http` runs in a container (`http` runs on the host through `safeFetch`).
    if (draft.spec.checks.some((c) => c.kind !== 'http') && !(await this.deps.dockerAvailable())) {
      warnings.push('docker_unavailable');
    }
    for (const checkId of this.deps.alreadyPassing?.(id) ?? []) {
      warnings.push(`already_passing:${checkId}`);
    }
    const strengths = Object.fromEntries(draft.spec.checks.map((c) => [c.id, checkStrength(c)]));
    return { draft, lock, tier: lock?.tier ?? evaluation.tier, strengths, warnings };
  }

  async approve(i: {
    id: string;
    rev: number;
    draftSha256: string;
    acknowledgeWeak?: boolean;
  }): Promise<{ lock: GoalCheckLock }> {
    const lock = await this.mapped(() =>
      this.deps.review.approveDraft({
        goalId: i.id,
        rev: i.rev,
        draftSha256: i.draftSha256,
        actor: WEB_ACTOR,
        via: 'web',
        operator: true,
        acknowledgeWeak: i.acknowledgeWeak ?? false,
      }),
    );
    return { lock };
  }

  /** A person's edit of the drafted checks: a new `operator` draft revision, validated like an agent's. */
  async edit(i: { id: string; spec: VerifierSpec }): Promise<{ draft: GoalCheckDraft }> {
    const { store } = this.deps;
    const goal = this.goal(i.id);
    if (goal.status !== 'awaiting_approval' || store.getLock(i.id)) {
      throw new GoalReviewApiError(
        'CONFLICT',
        409,
        `goal ${i.id} is ${goal.status}${store.getLock(i.id) ? ' and its checks are locked' : ''}; its checks can no longer be edited`,
        'bad_state',
      );
    }
    const checked = validateCheckSpec(i.spec, { configuredDrivers: this.deps.configuredDrivers() });
    if (!checked.ok) {
      throw new GoalReviewApiError(
        'BAD_REQUEST',
        400,
        `checks are invalid: ${checked.issues
          .slice(0, 5)
          .map((x) => `${x.path || '(spec)'}: ${x.message}`)
          .join('; ')}`,
        undefined,
        checked.issues,
      );
    }
    const draft = store.saveDraft({
      goalId: i.id,
      spec: checked.spec,
      draftSha256: sha256Hex(canonicalJson(checked.spec)),
      draftedBy: 'operator',
      notes: null,
    });
    return { draft };
  }

  async reject(i: { id: string; reason: string; runUnverified: boolean }): Promise<{ goal: Goal }> {
    const goal = await this.mapped(() =>
      this.deps.review.rejectDraft({
        goalId: i.id,
        reason: i.reason,
        runUnverified: i.runUnverified,
        actor: WEB_ACTOR,
        via: 'web',
      }),
    );
    return { goal };
  }
}
