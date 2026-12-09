import type {
  ApprovalTier,
  EvidenceRow,
  Goal,
  GoalCheckDraft,
  GoalCheckLock,
  GoalStore,
  GoalVerificationStore,
  VerifierSpec,
} from '@ethosagent/types';
import {
  approvalWarnings,
  canonicalJson,
  checkStrength,
  classifyTier,
  describeCheck,
  type EvidencePruneResult,
  formatSpecIssues,
  missionPrivateNetworkRefusal,
  type ReviewErrorCode,
  ReviewServiceError,
  type ReviewView,
  readReview,
  sha256Hex,
  T2_TRIGGERS,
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
//   - `operator: true` is safe because no bearer key reaches `goals.*` (the namespace is not in
//       `SCOPE_MAP`, so middleware/dual-auth.ts fails closed); pinned by dual-auth-scope.test.ts
//       "goals.checks.approve is not reachable with any bearer key".
//   - an evidence blob is read only through its goal's own row ........ `evidenceGet` (404 for another goal's id);
//       purged -> 410, tampered -> 500, never served; text capped at `EVIDENCE_WIRE_TEXT_CAP`; pinned by
//       __tests__/goal-evidence.test.ts.
//   - the first look at a review is recorded ........................ `evidenceList` -> `markReviewStarted`;
//       pinned by goal-evidence.test.ts "records review_started when the goal is in review".
//   - an unknown review code is a 500, never a success ............... `refusal`; pinned by
//       "a code the table does not know fails closed".
//
// Limitations (no enforcer):
//   - `get`'s `alreadyPassing` is empty until D4 supplies it.

/** Wire status for each review-service refusal. The single place a `ReviewErrorCode` becomes HTTP. */
export const REVIEW_ERROR_HTTP: Record<
  ReviewErrorCode,
  { orpcCode: ReviewOrpcCode; status: number }
> = {
  conflict: { orpcCode: 'CONFLICT', status: 409 },
  bad_state: { orpcCode: 'CONFLICT', status: 409 },
  lock_mismatch: { orpcCode: 'CONFLICT', status: 409 },
  forbidden: { orpcCode: 'FORBIDDEN', status: 403 },
  weak_spec: { orpcCode: 'UNPROCESSABLE_CONTENT', status: 422 },
  not_found: { orpcCode: 'NOT_FOUND', status: 404 },
  unavailable: { orpcCode: 'SERVICE_UNAVAILABLE', status: 503 },
};

export type ReviewOrpcCode =
  | 'INTERNAL_SERVER_ERROR'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'UNPROCESSABLE_CONTENT'
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'GONE'
  | 'SERVICE_UNAVAILABLE';

/** Longest reopen reason kept; longer ones are cut. */
export const REOPEN_REASON_CAP = 2048;

/** Most characters of one evidence blob sent to the browser; the blob itself is capped at 1 MiB at write. */
export const EVIDENCE_WIRE_TEXT_CAP = 256 * 1024;

/** The one read of evidence bytes: `EvidenceStore.read` (hash re-check, purge and redaction refusals). */
export interface EvidenceReader {
  read(
    row: EvidenceRow,
    opts: { operator: boolean },
  ): Promise<{ text: string } | { refused: 'redacted' | 'purged' | 'missing' | 'hash_mismatch' }>;
}

/**
 * The one deleter of evidence bytes and rows, `EvidenceStore.prune` (through `LockedEvidenceStore`). The web adds
 * no second deleter and chooses no goals: it forwards the age, and prune selects the terminal goals itself once it
 * holds the lock.
 */
export interface EvidencePruner {
  run(i: { olderThanMs: number; dryRun: boolean }): Promise<EvidencePruneResult>;
}

/** What the composition root hands the web as its evidence store: the one read, and the one pruner when present. */
export type EvidenceFace = EvidenceReader & { prune?: EvidencePruner['run'] };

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
export interface GoalReviewPort<Via extends string = 'web'> {
  approveDraft(i: {
    goalId: string;
    rev: number;
    draftSha256: string;
    actor: string;
    via: Via;
    operator: boolean;
    acknowledgeWeak: boolean;
  }): Promise<GoalCheckLock>;
  rejectDraft(i: {
    goalId: string;
    reason: string;
    runUnverified: boolean;
    actor: string;
    via: Via;
  }): Promise<Goal>;
  /** A person's accept, reject or retry of a `needs_review` goal (`GoalReviewService.decideReview`). */
  decideReview(i: {
    goalId: string;
    kind: 'accept' | 'reject' | 'retry';
    note: string;
    actor: string;
    via: Via;
  }): Promise<Goal>;
  /** Records the first look at a review, once (`GoalReviewService.markReviewStarted`). */
  markReviewStarted(goalId: string, actor: string): void;
  /** A person says a completed goal was not done (`GoalReviewService.reopen`); once per goal. */
  reopen(i: { goalId: string; reason: string; actor: string; via: Via }): Goal | Promise<Goal>;
}

export interface GoalReviewWebDeps {
  store: Pick<GoalStore, 'get' | 'getAttempts' | 'getEvents'> &
    Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'saveDraft' | 'listEvidence'>;
  review: GoalReviewPort;
  /** Evidence bytes; absent when the host composed no evidence store (reads answer 503). */
  evidence?: EvidenceReader;
  /** Evidence pruning (`goals.evidence.prune`); absent when the host composed no evidence store (answers 503). */
  prune?: EvidencePruner;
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
  /** `approvalWarnings` codes: `weak_spec`, `docker_unavailable`, `already_passing:<checkId>`, `workspace_modified:<n>`. */
  warnings: string[];
  /** `describeCheck` lines of each check in `draft`, by id: what the card shows the approver. */
  facts: Record<string, string[]>;
  /** `T2_TRIGGERS`: what makes a check T2, for the tier tooltip. */
  t2Triggers: string[];
}

/** A review refusal as its wire error, read from `REVIEW_ERROR_HTTP`; a code the table lacks is a 500. */
function refusal(code: ReviewErrorCode, message: string): GoalReviewApiError {
  const http = REVIEW_ERROR_HTTP[code] ?? { orpcCode: 'INTERNAL_SERVER_ERROR', status: 500 };
  return new GoalReviewApiError(http.orpcCode, http.status, message, code);
}

const WEB_ACTOR = 'web';

export class GoalReviewWebService {
  constructor(private readonly deps: GoalReviewWebDeps) {}

  /**
   * The same service, but a decision on a goal goes to the review service of the loop that OWNS the goal (its
   * team's, via the same `goalsFor` resolution `GoalsService` uses), else this one. Each loop composes its own
   * review service over its own sandbox and workdir, so a team goal approved on the main loop would build its
   * lock from the wrong workspace. Pinned by __tests__/goal-review.service.test.ts "routedBy".
   */
  routedBy(
    reviewFor: (
      personalityId: string,
    ) => Promise<{ review?: GoalReviewPort<'web' | 'cli'> } | undefined>,
  ): GoalReviewWebService {
    const main = this.deps.review;
    const owner = async (goalId: string): Promise<GoalReviewPort> => {
      const pid = this.deps.store.get(goalId)?.personalityId;
      return (pid ? (await reviewFor(pid))?.review : undefined) ?? main;
    };
    return new GoalReviewWebService({
      ...this.deps,
      review: {
        approveDraft: async (i) => (await owner(i.goalId)).approveDraft(i),
        rejectDraft: async (i) => (await owner(i.goalId)).rejectDraft(i),
        decideReview: async (i) => (await owner(i.goalId)).decideReview(i),
        markReviewStarted: (goalId, actor) => main.markReviewStarted(goalId, actor),
        reopen: async (i) => (await owner(i.goalId)).reopen(i),
      },
    });
  }

  private goal(id: string): Goal {
    const goal = this.deps.store.get(id);
    if (!goal) throw refusal('not_found', `goal ${id} not found`);
    return goal;
  }

  /** Run a review-service call, turning its refusals into wire errors. Anything else propagates. */
  private async mapped<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof ReviewServiceError) {
        throw refusal(err.code, err.message);
      }
      throw err;
    }
  }

  async get(id: string): Promise<ChecksView> {
    this.goal(id);
    const draft = this.deps.store.latestDraft(id);
    const lock = this.deps.store.getLock(id);
    // Facts describe the checks in force: the lock's spec once locked (the authority), the draft before.
    const factSpec = lock?.payload.spec ?? draft?.spec;
    const facts = Object.fromEntries((factSpec?.checks ?? []).map((c) => [c.id, describeCheck(c)]));
    if (!draft) {
      return {
        draft: null,
        lock,
        tier: lock?.tier ?? 'T0',
        strengths: {},
        warnings: [],
        facts,
        t2Triggers: [...T2_TRIGGERS],
      };
    }
    const warnings = approvalWarnings({
      draft,
      dockerAvailable: await this.deps.dockerAvailable(),
      alreadyPassing: this.deps.alreadyPassing?.(id) ?? [],
      attemptsRun: this.deps.store.getAttempts(id).length,
    });
    const strengths = Object.fromEntries(draft.spec.checks.map((c) => [c.id, checkStrength(c)]));
    const tier = lock?.tier ?? classifyTier(draft.spec);
    return { draft, lock, tier, strengths, warnings, facts, t2Triggers: [...T2_TRIGGERS] };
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
      throw refusal(
        'bad_state',
        `goal ${i.id} is ${goal.status}${store.getLock(i.id) ? ' and its checks are locked' : ''}; its checks can no longer be edited`,
      );
    }
    const checked = validateCheckSpec(i.spec, { configuredDrivers: this.deps.configuredDrivers() });
    if (!checked.ok) {
      throw new GoalReviewApiError(
        'BAD_REQUEST',
        400,
        `checks are invalid: ${formatSpecIssues(checked.issues, { max: 5, sep: '; ' })}`,
        undefined,
        checked.issues,
      );
    }
    const noPrivate = goal.origin?.startsWith('mission:')
      ? missionPrivateNetworkRefusal(checked.spec)
      : null;
    if (noPrivate !== null) throw new GoalReviewApiError('BAD_REQUEST', 400, noPrivate);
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

  /** The review panel's data for a goal in `needs_review`; opening it records `review_started` once. */
  async reviewGet(id: string): Promise<ReviewView> {
    const view = await this.mapped(async () => readReview(this.deps.store, id));
    this.deps.review.markReviewStarted(id, WEB_ACTOR);
    return view;
  }

  async decide(i: {
    id: string;
    kind: 'accept' | 'reject' | 'retry';
    note: string;
  }): Promise<{ goal: Goal }> {
    const goal = await this.mapped(() =>
      this.deps.review.decideReview({
        goalId: i.id,
        kind: i.kind,
        note: i.note,
        actor: WEB_ACTOR,
        via: 'web',
      }),
    );
    return { goal };
  }

  /** The goal's evidence rows. Opening the page of a goal in review records `review_started` once. */
  async evidenceList(i: { id: string; attemptN?: number }): Promise<{ rows: EvidenceRow[] }> {
    const goal = this.goal(i.id);
    const rows = this.deps.store.listEvidence(
      i.id,
      i.attemptN === undefined ? undefined : { attemptN: i.attemptN },
    );
    if (goal.status === 'needs_review') this.deps.review.markReviewStarted(i.id, WEB_ACTOR);
    return { rows };
  }

  /**
   * One blob of a goal's evidence, as text. The row is looked up in THIS goal's rows (an id of another goal
   * is a 404) and the bytes come only from `EvidenceReader.read`; no path is ever taken from the request.
   */
  async evidenceGet(i: { id: string; evidenceId: string }): Promise<{
    mime: string;
    text: string;
    redacted: boolean;
    truncated: boolean;
  }> {
    this.goal(i.id);
    const reader = this.deps.evidence;
    if (!reader) {
      throw new GoalReviewApiError(
        'SERVICE_UNAVAILABLE',
        503,
        'Evidence is not available on this server.',
      );
    }
    const row = this.deps.store.listEvidence(i.id).find((r) => r.id === i.evidenceId);
    if (!row) throw refusal('not_found', `evidence ${i.evidenceId} not found for goal ${i.id}`);
    const out = await reader.read(row, { operator: true });
    if ('refused' in out) {
      switch (out.refused) {
        case 'purged':
          throw new GoalReviewApiError('GONE', 410, 'This evidence was purged.');
        case 'missing':
          throw refusal('not_found', 'The evidence bytes are missing.');
        default:
          // `hash_mismatch` (tampered bytes) and `redacted` (cannot happen for an operator read): never served.
          throw new GoalReviewApiError(
            'INTERNAL_SERVER_ERROR',
            500,
            `The evidence could not be read safely (${out.refused}).`,
          );
      }
    }
    const cut = out.text.length > EVIDENCE_WIRE_TEXT_CAP;
    return {
      mime: row.mime,
      text: cut ? out.text.slice(0, EVIDENCE_WIRE_TEXT_CAP) : out.text,
      redacted: row.redacted,
      truncated: row.truncated || cut,
    };
  }

  /**
   * `ethos goals evidence prune` for the web: purge the evidence of TERMINAL goals older than `olderThanDays`
   * (rows stay, lock payloads and baselines never go). `dryRun` counts only. The terminal goals are chosen
   * inside `EvidenceStore.prune`'s lock (`terminalGoalIds`), as for the CLI; this passes none. Pinned by
   * __tests__/goal-evidence-prune.test.ts and wire-goals-prune.test.ts.
   */
  async evidencePrune(i: {
    olderThanDays: number;
    dryRun: boolean;
  }): Promise<EvidencePruneResult & { dryRun: boolean; goals: number; olderThanDays: number }> {
    const { prune } = this.deps;
    if (!prune) {
      throw new GoalReviewApiError(
        'SERVICE_UNAVAILABLE',
        503,
        'Evidence pruning is not available on this server.',
      );
    }
    const counts = await prune.run({ olderThanMs: i.olderThanDays * 86_400_000, dryRun: i.dryRun });
    return { dryRun: i.dryRun, olderThanDays: i.olderThanDays, ...counts };
  }

  /**
   * The reason is trimmed and capped at `REOPEN_REASON_CAP`; an empty one is a 422 (the review row would say
   * nothing). Pinned by goal-evidence.test.ts "goals.reopen".
   */
  async reopen(i: { id: string; reason: string }): Promise<{ goal: Goal }> {
    const reason = i.reason.trim().slice(0, REOPEN_REASON_CAP);
    if (reason.length === 0) throw refusal('weak_spec', 'say why the goal was not done');
    const goal = await this.mapped(async () =>
      this.deps.review.reopen({ goalId: i.id, reason, actor: WEB_ACTOR, via: 'web' }),
    );
    return { goal };
  }
}
