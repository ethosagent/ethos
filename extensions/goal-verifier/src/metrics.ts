// Verification metrics (plan Task F2): read-only aggregates over the goal store, so a person can see whether
// verifier-first goals do what they promise (false "done" rate, check coverage, review time, spend).
//
// What this guarantees, and what enforces it (rule 12):
//   - it writes nothing .................................... it calls only `list`, `getEvents`, `getAttempts`, `getLock`
//       and `listReviews`; pinned by __tests__/metrics.test.ts (the store is a real SQLiteGoalStore).
//   - the false-done rate cannot be biased by the verifier mode ... reopen rows are read from `goal_reviews` for every
//       completed goal, whatever its level (ruling P29); pinned by "false-done is reopens over completed ...".
//   - the share denominator leaves skipped goals out ........ `isEligible`; pinned by "executable-check share ...".
//
// Definitions (all windows are `[since, until]` in epoch ms):
//   - completed:   goals with status `completed` and `completedAt` in the window; level = `verificationLevel`, an
//                  unstamped goal is `pre_verifier`.
//   - falseDone:   of those goals, the ones with a `reopen` review row (one per goal, ruling P15), however late.
//   - eligible:    goals STARTED in the window that went through check drafting: locked, or `checks_drafted` without
//                  a `skipped` reason. A goal the verifier never saw (mode off) is not eligible.
//   - review min:  `review_started` -> the next accept/reject/retry `review_decided`, decided in the window.
//   - approval min: `checks_drafted { awaiting }` -> the next `checks_locked`, locked in the window.
//   - contested / test-infra rate: attempts finished in the window that carry a lock hash (verified attempts) whose
//                  verdict has a `contested` criterion / the `test_infra_changed` flag.
//   - weak spec:   locks approved in the window whose spec has no strong check.
//
// Limitations (no enforcer): the aggregation is in TypeScript over the store's read methods, not one SQL query, so
// it reads the events and attempts of every goal that overlaps the window (at most `MAX_GOALS` newest goals).

import type {
  GoalEvent,
  GoalStore,
  GoalVerificationStore,
  VerificationLevel,
} from '@ethosagent/types';
import { checkStrength } from './spec';

/** Newest goals read per call; older goals fall out of the aggregate. */
export const MAX_GOALS = 5000;

const LEVELS: readonly VerificationLevel[] = [
  'verified',
  'verified_host',
  'human',
  'unverified',
  'legacy',
];

export interface Percentiles {
  count: number;
  p50: number | null;
  p90: number | null;
}

export interface VerifierMetrics {
  window: { since: string; until: string };
  completed: number;
  completedByLevel: Record<VerificationLevel | 'pre_verifier', number>;
  falseDone: number;
  falseDoneRate: number;
  falseDoneRateByLevel: Partial<Record<VerificationLevel, number>>;
  goalsWithExecutableCheck: number;
  eligibleGoals: number;
  executableCheckShare: number;
  reviewMinutes: Percentiles;
  approvalMinutes: Percentiles;
  contestedRate: number;
  weakSpecShare: number;
  testInfraFlagRate: number;
  lockViolations: number;
  verifySpendUsd: number;
}

export interface UsageRow {
  sourceRef: string;
  costUsd: number;
  kind: string;
}

const ratio = (n: number, d: number): number => (d > 0 ? n / d : 0);

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

function summarize(minutes: number[]): Percentiles {
  const sorted = [...minutes].sort((a, b) => a - b);
  return { count: sorted.length, p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9) };
}

export async function computeVerifierMetrics(i: {
  store: GoalStore & GoalVerificationStore;
  usage: (from: number, to: number) => Promise<UsageRow[]>;
  since: number;
  until: number;
}): Promise<VerifierMetrics> {
  const { store, since, until } = i;
  const inWindow = (t: number | null | undefined): t is number =>
    typeof t === 'number' && t >= since && t <= until;

  const goals = store.list({ limit: MAX_GOALS });
  const completedByLevel: VerifierMetrics['completedByLevel'] = {
    verified: 0,
    verified_host: 0,
    human: 0,
    unverified: 0,
    legacy: 0,
    pre_verifier: 0,
  };
  const reopenedByLevel: Record<string, number> = {};
  let completed = 0;
  let falseDone = 0;
  let eligible = 0;
  let withExecutable = 0;
  let locks = 0;
  let weakLocks = 0;
  let lockViolations = 0;
  let verifiedAttempts = 0;
  let contested = 0;
  let testInfra = 0;
  const review: number[] = [];
  const approval: number[] = [];

  for (const g of goals) {
    const overlaps = g.startedAt <= until && (g.completedAt === null || g.completedAt >= since);
    if (!overlaps) continue;
    const events = store.getEvents(g.id);

    if (g.status === 'completed' && inWindow(g.completedAt)) {
      const level = g.verificationLevel ?? 'pre_verifier';
      completed++;
      completedByLevel[level]++;
      if (store.listReviews(g.id).some((r) => r.kind === 'reopen')) {
        falseDone++;
        reopenedByLevel[level] = (reopenedByLevel[level] ?? 0) + 1;
      }
    }

    const lock = store.getLock(g.id);
    if (inWindow(g.startedAt) && isEligible(events, lock !== null)) {
      eligible++;
      if (lock && lock.payload.spec.checks.length > 0) withExecutable++;
    }
    if (lock && inWindow(lock.approvedAt)) {
      locks++;
      if (!lock.payload.spec.checks.some((c) => checkStrength(c) === 'strong')) weakLocks++;
    }

    reviewAndApproval(events, inWindow, review, approval);
    lockViolations += events.filter(
      (e) => e.eventType === 'lock_violation' && inWindow(e.createdAt),
    ).length;

    for (const a of store.getAttempts(g.id)) {
      const v = a.verdict;
      if (!v || v.lockSha256 === undefined || !inWindow(a.completedAt)) continue;
      verifiedAttempts++;
      if (v.perCriterion.some((c) => c.status === 'contested')) contested++;
      if (v.flags?.includes('test_infra_changed')) testInfra++;
    }
  }

  const goalIds = new Set(goals.map((g) => g.id));
  const spend = (await i.usage(since, until))
    .filter((r) => r.kind === 'goal_judge' && goalIds.has(r.sourceRef))
    .reduce((sum, r) => sum + r.costUsd, 0);

  const falseDoneRateByLevel: VerifierMetrics['falseDoneRateByLevel'] = {};
  for (const level of LEVELS) {
    if (completedByLevel[level] > 0) {
      falseDoneRateByLevel[level] = ratio(reopenedByLevel[level] ?? 0, completedByLevel[level]);
    }
  }

  return {
    window: { since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    completed,
    completedByLevel,
    falseDone,
    falseDoneRate: ratio(falseDone, completed),
    falseDoneRateByLevel,
    goalsWithExecutableCheck: withExecutable,
    eligibleGoals: eligible,
    executableCheckShare: ratio(withExecutable, eligible),
    reviewMinutes: summarize(review),
    approvalMinutes: summarize(approval),
    contestedRate: ratio(contested, verifiedAttempts),
    weakSpecShare: ratio(weakLocks, locks),
    testInfraFlagRate: ratio(testInfra, verifiedAttempts),
    lockViolations,
    verifySpendUsd: spend,
  };
}

/** Went through check drafting and was not skipped as small, creator-authored or of a non-goal origin. */
function isEligible(events: readonly GoalEvent[], locked: boolean): boolean {
  if (locked) return true;
  return events.some((e) => e.eventType === 'checks_drafted' && e.payload.skipped === undefined);
}

const HUMAN_DECISIONS = new Set(['accept', 'reject', 'retry']);

/** One pass over a goal's seq-ordered events: review durations, and approval durations. */
function reviewAndApproval(
  events: readonly GoalEvent[],
  inWindow: (t: number) => boolean,
  review: number[],
  approval: number[],
): void {
  let started: number | null = null;
  let asked: number | null = null;
  for (const e of events) {
    switch (e.eventType) {
      case 'review_requested':
        started = null;
        break;
      case 'review_started':
        started ??= e.createdAt;
        break;
      case 'review_decided':
        if (started !== null && HUMAN_DECISIONS.has(String(e.payload.kind))) {
          if (inWindow(e.createdAt)) review.push((e.createdAt - started) / 60_000);
          started = null;
        }
        break;
      case 'checks_drafted':
        if (e.payload.awaiting === true) asked ??= e.createdAt;
        break;
      case 'checks_locked':
        if (asked !== null && inWindow(e.createdAt)) approval.push((e.createdAt - asked) / 60_000);
        asked = null;
        break;
      default:
        break;
    }
  }
}
