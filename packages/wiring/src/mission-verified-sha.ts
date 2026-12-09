import type { GoalVerifierPort } from '@ethosagent/goal-runner';
import {
  autoLandable,
  type LandYoloAcceptedPort,
  type MissionDecisionService,
} from '@ethosagent/mission-runner';
import type { PrMergeDeps } from '@ethosagent/tools-missions';
import type {
  Goal,
  GoalReviewRowVia,
  GoalStore,
  GoalVerificationStore,
  MissionAction,
} from '@ethosagent/types';
import { reviewFactsOf, thresholdOf } from './mission-review-facts';
import type { MaterializeResult } from './mission-verify-workspace';

type LedgerRow = Pick<MissionAction, 'actionClass' | 'state' | 'undoRecipeJson'> &
  Partial<Pick<MissionAction, 'toolName'>>;

/** The merged sha (`recipe.to`) of a `git_merge` row, else `null` (also for an unreadable recipe). */
function mergedShaOf(a: LedgerRow): string | null {
  if (a.actionClass !== 'git_merge') return null;
  try {
    const to = (JSON.parse(a.undoRecipeJson ?? 'null') as { to?: unknown } | null)?.to;
    return typeof to === 'string' ? to : null;
  } catch {
    return null;
  }
}

/**
 * The shas the owner took back: a `git_merge` row in state `undone` or `undo_failed` (the outcome of a
 * failed undo is unknown, so it fails closed) blocks its `to`, until a LATER `done` row of the owner's
 * redo (`toolName === 'redo'`) for that sha lifts it. Rows are read in ledger order (`listActions`,
 * oldest first), so an undo of the redo blocks it again. Only `MissionActionLedger.redo` (owner-only)
 * writes a `redo` row: `record` refuses that tool name from anyone else (`redo_reserved`), so the
 * agent cannot unblock a sha by itself. Pinned by `mission-redo-landable.test.ts`.
 */
export function undoneMerges(rows: readonly LedgerRow[]): Set<string> {
  const blocked = new Set<string>();
  for (const a of rows) {
    const sha = mergedShaOf(a);
    if (sha === null) continue;
    if (a.state === 'undone' || a.state === 'undo_failed') blocked.add(sha);
    else if (a.state === 'done' && a.toolName === 'redo') blocked.delete(sha);
  }
  return blocked;
}

/**
 * The goal-store reads the landing gate makes. All are REQUIRED (`ComposeMissionsDeps.goalStore` makes them
 * required), so the gate is never silently off: a store that lacks one does not compile; a test double that
 * does is cast, and the checks below still fail closed on an absent attempt, lock or event.
 */
export interface LandableReads {
  get(id: string): (Pick<Goal, 'origin'> & Partial<Pick<Goal, 'acceptanceCriteria'>>) | null;
  listReviews: GoalVerificationStore['listReviews'];
  getEvents: GoalStore['getEvents'];
  getAttempts: GoalStore['getAttempts'];
  getLock: GoalVerificationStore['getLock'];
}

/** A store double that lacks a read the gate needs answers "not landable", never a throw. */
const canRead = (s: Partial<LandableReads>): boolean =>
  typeof s.listReviews === 'function' &&
  typeof s.getEvents === 'function' &&
  typeof s.getAttempts === 'function' &&
  typeof s.get === 'function';

/**
 * The mission's own accept lands only while ALL of these hold (G-MSN-VERIFY, rule (a) to (d)):
 * (a) YOLO is active NOW (`yoloNow`, read at the merge);
 * (b) the accept row is `decidedBy === 'mission:auto'` and `via === 'mission_yolo'`, for attempt N;
 * (c) attempt N's `verify_done` carries exactly `sha` and `sandboxed: true`;
 * (d) the facts REBUILT from attempt N's stored verdict (`reviewFactsOf`, never what a runner passed) satisfy
 *     `autoLandable`: no tamper flag, no weak spec, at least one check and every check passing, no failed rubric
 *     item, no missing outcome, score at or over the lock's threshold. Only an unsettled rubric item is waived.
 * Pinned by mission-human-accept-gate.test.ts.
 */
export function autoAcceptedAt(
  s: LandableReads,
  goalId: string,
  sha: string,
  yoloNow: boolean,
): boolean {
  if (!yoloNow || !canRead(s)) return false;
  const goal = s.get(goalId);
  if (goal === null) return false;
  const events = s.getEvents(goalId);
  const attempts = s.getAttempts(goalId);
  return s
    .listReviews(goalId)
    .filter(
      (r) =>
        r.kind === 'accept' &&
        r.decidedBy === 'mission:auto' &&
        r.via === 'mission_yolo' &&
        r.attemptN !== null,
    )
    .some((r) => {
      const done = events
        .filter((e) => e.eventType === 'verify_done' && e.payload.attemptN === r.attemptN)
        .at(-1);
      if (done?.payload.sha !== sha || done.payload.sandboxed !== true) return false;
      const verdict = attempts.find((a) => a.n === r.attemptN)?.verdict;
      if (!verdict) return false;
      const reason = done.payload.reason;
      return autoLandable(
        reviewFactsOf(verdict, {
          threshold: thresholdOf(goal, s.getLock?.(goalId)),
          ...(typeof reason === 'string' ? { reason } : {}),
        }),
      );
    });
}

/**
 * The ONE predicate for "this `human`-level goal may land at `sha`": a person accepted the attempt checked at
 * `sha`, or the mission accepted it under the full YOLO rule (`autoAcceptedAt`). Used by the merge gate
 * (`defaultVerificationOf`) and the version verifier (`createVersionVerifier`), so they cannot disagree.
 */
export function landableAt(
  s: LandableReads,
  goalId: string,
  sha: string,
  yoloNow: boolean,
): boolean {
  if (!canRead(s)) return false;
  return humanAcceptedAt(s, goalId, sha) || autoAcceptedAt(s, goalId, sha, yoloNow);
}

/**
 * The newest attempt of `goalId` that the mission accepted itself (`mission:auto` via `mission_yolo`) and whose
 * `verify_done` recorded exactly `sha`, or null. The attempt the `land_yolo_accepted` question asks the owner
 * about (`MissionLander`); "Land" writes a person's accept for it, which `humanAcceptedAt` then honours.
 */
export function yoloAcceptedAttempt(
  s: Pick<LandableReads, 'listReviews' | 'getEvents'>,
  goalId: string,
  sha: string,
): number | null {
  if (typeof s.listReviews !== 'function' || typeof s.getEvents !== 'function') return null;
  const atSha = new Set(
    s
      .getEvents(goalId)
      .filter((e) => e.eventType === 'verify_done' && e.payload.sha === sha)
      .map((e) => e.payload.attemptN),
  );
  const hit = s
    .listReviews(goalId)
    .filter(
      (r) =>
        r.kind === 'accept' &&
        r.decidedBy === 'mission:auto' &&
        r.via === 'mission_yolo' &&
        r.attemptN !== null &&
        atSha.has(r.attemptN),
    )
    .at(-1);
  return hit?.attemptN ?? null;
}

/** The review-row `via` of an owner actor's answer: the web page, the CLI, or a chat card. */
const viaOfActor = (actor: string): GoalReviewRowVia =>
  actor === 'web:admin' ? 'web' : actor === 'cli' ? 'cli' : 'channel';

/**
 * The lander's `land_yolo_accepted` port (YOLO off only): the attempt to ask about (`yoloAcceptedAttempt`), the
 * question service's `ask` / `ownerAnswerOf` (read per call: it is built after the lander), and the owner's "Land"
 * as a person's `accept` row for that attempt, decided by the answering owner actor (never `mission:*`, since
 * `decide` admits owners only), which `humanAcceptedAt` then honours. Pinned by mission-yolo-off-land-question.test.ts.
 */
export function createLandYoloAcceptedPort(
  reads: Pick<LandableReads, 'listReviews' | 'getEvents'>,
  record: GoalVerificationStore['recordReview'],
  questions: () => Pick<MissionDecisionService, 'ask' | 'ownerAnswerOf'> | undefined,
): LandYoloAcceptedPort {
  const service = () => {
    const q = questions();
    if (q === undefined) throw new Error('missions_questions_unbound');
    return q;
  };
  return {
    attemptOf: (goalId, sha) => yoloAcceptedAttempt(reads, goalId, sha),
    ask: (input) => service().ask(input),
    ownerAnswerOf: (missionId, key) => service().ownerAnswerOf(missionId, key),
    acceptAsPerson: (goalId, attemptN, actor) =>
      record(goalId, attemptN, {
        kind: 'accept',
        note: 'landed by the owner after YOLO turned off (land_yolo_accepted)',
        decidedBy: actor,
        via: viaOfActor(actor),
      }),
  };
}

/** True when a person accepted (not `mission:*`) an attempt of `goalId` whose `verify_done` recorded `sha`. */
function humanAcceptedAt(
  s: Pick<LandableReads, 'listReviews' | 'getEvents'>,
  goalId: string,
  sha: string,
): boolean {
  const attempts = new Set(
    s
      .getEvents(goalId)
      .filter((e) => e.eventType === 'verify_done' && e.payload.sha === sha)
      .map((e) => e.payload.attemptN),
  );
  return s
    .listReviews(goalId)
    .some(
      (r) =>
        r.kind === 'accept' &&
        !r.decidedBy.startsWith('mission:') &&
        r.attemptN !== null &&
        attempts.has(r.attemptN),
    );
}

/**
 * The default `verificationOf` of `pr_merge` / `git_merge`, keyed by COMMIT (G-MSN-VERIFY): the
 * answer is `verified` at `sha` only when some completed goal of the SAME mission (`origin`
 * `mission:<id>`) has `verificationLevel` exactly `verified` and `verifiedSha === sha`. The caller
 * goal must itself belong to the mission (the tools already refuse a call with no goal). No `sha`,
 * another mission, `verified_host` or another commit: `null`. A commit whose `git_merge` was UNDONE
 * (a `git_merge` ledger row of the mission in state `undone` or `undo_failed`, whose recipe `to` is that sha) is
 * `null` too: the undo says the owner took that merge back, so the old verification does not
 * authorize landing it again (L3), until the owner's own redo of it is `done` (`undoneMerges`). Limitation: that check lists the mission's ledger rows and scans
 * them on every merge call, O(rows of the mission). Pinned by `mission-git-merge-loop.test.ts`.
 *
 * Also `verified` at `sha`: a completed goal of the mission at level `human` with `verifiedSha === sha`, that a
 * PERSON accepted (a `goal_reviews` accept row whose `decided_by` does not start with `mission:`) for an attempt
 * whose `verify_done` event recorded exactly `sha` (`humanAcceptedAt`), OR the mission itself accepted under
 * YOLO (`autoAcceptedAt`: YOLO active at this merge via `yoloOf`, `mission:auto` via `mission_yolo`, a sandboxed
 * attempt whose rebuilt facts pass `autoLandable`). Both are `landableAt`. No `yoloOf` means YOLO is off. A store
 * that cannot list reviews, events or attempts never satisfies it. Pinned by `mission-human-accept-gate.test.ts`.
 */
export function defaultVerificationOf(
  goals: LandableReads & {
    list(opts?: {
      status?: Goal['status'];
    }): Array<Pick<Goal, 'id' | 'origin' | 'verificationLevel' | 'verifiedSha'>>;
  },
  actionsOf: (missionId: string) => readonly LedgerRow[] | Promise<readonly LedgerRow[]> = () => [],
  yoloOf: (missionId: string) => boolean | Promise<boolean> = () => false,
): PrMergeDeps['verificationOf'] {
  return async ({ missionId, goalId, sha }) => {
    const origin = `mission:${missionId}`;
    if (sha === undefined || goals.get(goalId)?.origin !== origin) return null;
    if (undoneMerges(await actionsOf(missionId)).has(sha)) return null;
    const yoloNow = (await yoloOf(missionId)) === true;
    const hit = goals
      .list({ status: 'completed' })
      .some(
        (g) =>
          g.origin === origin &&
          g.verifiedSha === sha &&
          (g.verificationLevel === 'verified' ||
            (g.verificationLevel === 'human' && landableAt(goals, g.id, sha, yoloNow))),
      );
    return hit ? { level: 'verified', sha } : null;
  };
}

export interface MissionWorkspacesPort {
  /** `materializeGoalCommit` for a mission goal; `null` for a goal that is not one. */
  materialize(goal: Pick<Goal, 'id'>): Promise<MaterializeResult | null>;
  /** `containedGoal`: the goal's exec (workspace key `goal:<id>`) runs in the mission box. */
  contained(goal: Pick<Goal, 'id' | 'personalityId'>): boolean;
}

export interface MissionWorkspaces {
  /**
   * Materializes `goal` and registers it live; the registration lasts until `release`. `token`
   * identifies THIS holder: `release` deletes the entry only while it still carries that token, so one
   * holder's release never clears another concurrent holder's checkout.
   */
  prepare(goal: Goal): Promise<{ result: MaterializeResult | null; token: symbol }>;
  release(goalId: string, token: symbol): void;
  /** The verify dir while `goal` is live, else `fallback` (the host workdir of every other goal). */
  workdirOf(goal: Pick<Goal, 'id'>, fallback: string): string;
  /** True only for a goal whose commit was materialized by the call in progress. */
  materialized(goal: Pick<Goal, 'id'>): boolean;
  /** `materialized` AND the goal's exec is contained: the only mission case `workerSandboxed` counts. */
  sandboxed(goal: Pick<Goal, 'id' | 'personalityId'>): boolean;
}

/** The per-goal "materialized by this call" map (G-MSN-VERIFY): set by `withMissionWorkspace`, read by the verifier. */
export function createMissionWorkspaces(port: MissionWorkspacesPort): MissionWorkspaces {
  const live = new Map<string, { dir: string; token: symbol }>();
  const ws: MissionWorkspaces = {
    prepare: async (goal) => {
      const token = Symbol(goal.id);
      const r = await port.materialize(goal);
      if (r === null || (!r.ok && r.code === 'no_box')) return { result: null, token };
      if (r.ok) live.set(goal.id, { dir: r.dir, token });
      return { result: r, token };
    },
    release: (id, token) => {
      if (live.get(id)?.token === token) live.delete(id);
    },
    workdirOf: (goal, fallback) => live.get(goal.id)?.dir ?? fallback,
    materialized: (goal) => live.has(goal.id),
    sandboxed: (goal) => live.has(goal.id) && port.contained(goal),
  };
  return ws;
}

/**
 * `buildLock`'s workspace step (the human-approval path, outside `withMissionWorkspace`): materializes
 * the goal and answers the release `buildLock` must run in a `finally`, so the registration does not
 * outlive the lock build (a later build, after the box HEAD moved, materializes again). Inside a
 * wrapped call the goal is already materialized: nothing to do, nothing to release (`undefined`).
 * Throws `mission_workspace_<code>` on a hard failure. Pinned by `mission-lock-workspace.test.ts`.
 */
export async function prepareForLock(
  ws: MissionWorkspaces,
  goal: Goal | Pick<Goal, 'id'>,
): Promise<(() => void) | undefined> {
  if (ws.materialized(goal)) return undefined;
  const { result: r, token } = await ws.prepare(goal as Goal);
  if (r !== null && !r.ok) {
    ws.release(goal.id, token);
    throw new Error(`mission_workspace_${r.code}`);
  }
  return () => ws.release(goal.id, token);
}

const notCommitted = (code: string): boolean => code === 'dirty_tree' || code === 'detached_head';

const NOT_COMMITTED_GAP: Record<string, string> = {
  dirty_tree:
    'The work is not committed: run `git add -A && git commit` on the current branch before finishing; verification checks only the committed HEAD.',
  detached_head:
    'The repo is on a detached HEAD: check out the branch the work started on, then commit (`git add -A && git commit`); verification checks only the committed HEAD.',
};

/** The synthetic verdict for work the verifier cannot see: it names the cause and the fix (no check ran). */
function notCommittedResult(code: string) {
  return {
    score: 0,
    perCriterion: [
      {
        id: 'workspace_committed',
        pass: false,
        status: 'fail' as const,
        method: 'command' as const,
        evidence: code,
        gap: NOT_COMMITTED_GAP[code] ?? NOT_COMMITTED_GAP.dirty_tree,
      },
    ],
    flags: ['workspace_not_committed'],
    decision: 'retry' as const,
  };
}

/**
 * Wraps the verifier so a mission goal's checks run on the exact commit they stamp (G-MSN-VERIFY).
 * `autoLock`, `captureBaseline` and `verify` first materialize the goal's committed HEAD
 * (`materializeGoalCommit`) and hold it live for the call, so `workdirOf` points the check sandbox at
 * the verify dir. A converged `verified` result carries `verifiedSha` = the materialized sha, never a
 * later HEAD read. A dirty tree or detached HEAD at verify time is a synthetic `retry` flagged
 * `workspace_not_committed` (it uses an attempt, no review park); any other failure throws, so the
 * goal fails closed. A goal that is not a mission goal, or a mission with no box, passes through
 * unchanged and is never stamped. Pinned by `mission-git-merge-loop.test.ts`.
 */
export function withMissionWorkspace(
  verifier: GoalVerifierPort,
  ws: MissionWorkspaces,
): GoalVerifierPort {
  const holding = async <T>(
    goal: Goal,
    run: (r: MaterializeResult | null) => Promise<T>,
  ): Promise<T> => {
    let token: symbol | undefined;
    try {
      const p = await ws.prepare(goal);
      token = p.token;
      return await run(p.result);
    } finally {
      if (token !== undefined) ws.release(goal.id, token);
    }
  };
  const hard = (r: MaterializeResult | null): void => {
    if (r !== null && !r.ok) throw new Error(`mission_workspace_${r.code}`);
  };
  return {
    needsApproval: (g) => verifier.needsApproval(g),
    latestDraftRev: (id) => verifier.latestDraftRev(id),
    approvedCheckDescriptions: (g) => verifier.approvedCheckDescriptions(g),
    autoLock: (g) =>
      holding(g, async (r) => {
        hard(r);
        return verifier.autoLock(g);
      }),
    captureBaseline: (g) =>
      holding(g, async (r) => {
        hard(r);
        return verifier.captureBaseline(g);
      }),
    verify: (i) =>
      holding(i.goal, async (r) => {
        if (r !== null && !r.ok) {
          if (!notCommitted(r.code)) hard(r);
          return notCommittedResult(r.code);
        }
        const result = await verifier.verify(i);
        if (r === null) return result;
        // Every decision records the commit its checks ran on (`verify_done.sha`); only a converged
        // `verified` result is also stamped as the goal's verifiedSha.
        // Read while the goal is still live: `sandboxed` is false once `holding` releases it.
        const checked = { ...result, checkedSha: r.sha, checkedSandboxed: ws.sandboxed(i.goal) };
        return result.decision === 'converged' && result.level === 'verified'
          ? { ...checked, verifiedSha: r.sha }
          : checked;
      }),
  };
}
