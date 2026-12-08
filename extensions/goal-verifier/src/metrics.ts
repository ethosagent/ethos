// Verification metrics (plan Task F2): read-only aggregates over the goal store, so a person can see whether
// verifier-first goals do what they promise (false "done" rate, check coverage, review time, spend).
//
// What this guarantees, and what enforces it (rule 12):
//   - it writes nothing .................................... the store port below has two read methods only;
//       pinned by __tests__/metrics.test.ts "reads through the two read-only store methods and writes nothing".
//   - the false-done rate cannot be biased by the verifier mode ... reopen rows are read for every completed
//       goal, whatever its level (ruling P29); metrics.test.ts "false-done is reopens over completed,
//       overall and per level" (every level counted) and packages/wiring/src/__tests__/goal-verification-wiring.test.ts
//       "F2" (composed in every mode).
//   - the share denominator leaves skipped goals out ........ `isEligible`; pinned by "executable-check share ...".
//   - the window is applied in SQL, so a goal that finished long before it is never read and no goal is dropped
//       by a cap; pinned by extensions/goal-store/src/__tests__/metrics-store.test.ts (what is read) and
//       "no goal drops out of the aggregate ..." (no cap).
//   - every filter is inclusive at both ends of `[since, until]`; pinned by the "window" cases in metrics.test.ts.
//
// Definitions (all windows are `[since, until]` in epoch ms):
//   - completed:   goals with status `completed` and `completedAt` in the window; level = `verificationLevel`, an
//                  unstamped goal is `pre_verifier`.
//   - falseDone:   of those goals, the ones with a `reopen` review row (one per goal, ruling P15), however late
//                  (so the rate of a past window rises as later reopens land).
//   - eligible:    goals STARTED in the window that went through check drafting: locked, or `checks_drafted` without
//                  a `skipped` reason. A goal the verifier never saw (mode off) is not eligible.
//   - review min:  `review_started` -> the next accept/reject/retry `review_decided`, decided in the window.
//   - approval min: `checks_drafted { awaiting }` -> the next `checks_locked`, locked in the window.
//   - contested / test-infra rate: attempts finished in the window that carry a lock hash (verified attempts) whose
//                  verdict has a `contested` criterion / a `test_infra_changed`, `deps_changed` or
//                  `runner_config_changed` flag.
//   - weak spec:   locks approved in the window whose spec has no strong check.
//   - spend:       `goal_judge` usage rows in the window that name a goal of this store. That kind also meters the
//                  legacy check judge, so "verify spend" includes it.
//
// Scope: the metrics read the goals store they are given. There is one `goals.db` per data dir and team loops
// share it (createTeamAgentLoop reuses the data dir), so team goals are aggregated with the rest.

import type { GoalEvent, VerificationLevel, VerifierSpec } from '@ethosagent/types';
import { checkStrength } from './spec';

/** What `computeVerifierMetrics` reads: the two bounded queries of `MetricsGoalStore` (@ethosagent/goal-store/metrics). */
export interface MetricsSource {
  metricsWindow(since: number, until: number): MetricsWindowData;
  knownGoalIds(ids: Iterable<string>): Set<string>;
}

export interface MetricsWindowData {
  goals: ReadonlyArray<{
    id: string;
    status: string;
    startedAt: number;
    completedAt: number | null;
    verificationLevel: VerificationLevel | null;
    reopened: boolean;
  }>;
  /** Verifier events of those goals, ordered by goal then seq. */
  events: readonly GoalEvent[];
  attempts: ReadonlyArray<{
    goalId: string;
    completedAt: number;
    verdict: {
      lockSha256?: string;
      perCriterion: ReadonlyArray<{ status?: string }>;
      flags?: readonly string[];
    };
  }>;
  locks: ReadonlyArray<{ goalId: string; approvedAt: number; payload: { spec: VerifierSpec } }>;
}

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
const TEST_INFRA_COUNTED: ReadonlySet<string> = new Set([
  'test_infra_changed',
  'deps_changed',
  'runner_config_changed',
]);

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
  store: MetricsSource;
  usage: (from: number, to: number) => Promise<UsageRow[]>;
  since: number;
  until: number;
}): Promise<VerifierMetrics> {
  const { since, until } = i;
  const inWindow = (t: number | null | undefined): t is number =>
    typeof t === 'number' && t >= since && t <= until;

  const data = i.store.metricsWindow(since, until);
  const eventsOf = new Map<string, GoalEvent[]>();
  for (const e of data.events) {
    const list = eventsOf.get(e.goalId);
    if (list) list.push(e);
    else eventsOf.set(e.goalId, [e]);
  }
  const lockOf = new Map(data.locks.map((l) => [l.goalId, l]));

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

  for (const g of data.goals) {
    const events = eventsOf.get(g.id) ?? [];

    if (g.status === 'completed' && inWindow(g.completedAt)) {
      const level = g.verificationLevel ?? 'pre_verifier';
      completed++;
      completedByLevel[level]++;
      if (g.reopened) {
        falseDone++;
        reopenedByLevel[level] = (reopenedByLevel[level] ?? 0) + 1;
      }
    }

    const lock = lockOf.get(g.id);
    if (inWindow(g.startedAt) && isEligible(events, lock !== undefined)) {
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
  }

  // `data.attempts` are already the ones finished in the window (the store's query, pinned by metrics-store.test.ts).
  for (const a of data.attempts) {
    const v = a.verdict;
    if (v.lockSha256 === undefined) continue;
    verifiedAttempts++;
    if (v.perCriterion.some((c) => c.status === 'contested')) contested++;
    // deps_changed and runner_config_changed were split out of test_infra_changed: the count keeps all three.
    if (v.flags?.some((f) => TEST_INFRA_COUNTED.has(f))) testInfra++;
  }

  const rows = (await i.usage(since, until)).filter((r) => r.kind === 'goal_judge');
  const known = i.store.knownGoalIds(rows.map((r) => r.sourceRef));
  const spend = rows.filter((r) => known.has(r.sourceRef)).reduce((sum, r) => sum + r.costUsd, 0);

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
