import { INFRA_REVIEW_FLAGS, TAMPER_FLAGS } from '@ethosagent/goal-verifier';
import type { GoalReviewVerdictFacts } from '@ethosagent/mission-runner';
import {
  type CriterionResult,
  type Goal,
  type GoalCheckLock,
  type Verdict,
  weightedScore,
} from '@ethosagent/types';

/**
 * How one criterion counts. `pass` and `fail` are settled; `unsettled` is `contested`, `unverifiable` or settled
 * by a person without a pass (neither a failure nor a pass); `none` is a rubric item under the threshold (the
 * verdict's own score already weighs it). `status` is read FIRST: the verifier sets `pass: status === 'pass'`, so
 * `pass === false` alone cannot tell a failure from a criterion nobody could settle.
 */
function outcomeOf(c: CriterionResult, threshold: number): 'pass' | 'fail' | 'unsettled' | 'none' {
  if (c.status === 'pass') return 'pass';
  if (c.status === 'fail') return 'fail';
  if (c.status === 'contested' || c.status === 'unverifiable') return 'unsettled';
  if (c.pass === true) return 'pass';
  if (c.pass === false) return 'fail';
  if (c.method === 'human') return 'unsettled';
  return (c.score ?? 0) >= threshold ? 'pass' : 'none';
}

/** A rubric item is judged by the panel (`method: 'panel'`), or carries neither `pass` nor `status` (the legacy judge). */
const isRubric = (c: CriterionResult): boolean =>
  c.method === 'panel' || (c.method !== 'human' && c.pass === undefined && c.status === undefined);

/** The threshold the verifier judged against: the lock's, else the goal's own spec, else 1 (`judgedSpec`, goal-runner retry-context.ts). */
export function thresholdOf(
  goal: Partial<Pick<Goal, 'acceptanceCriteria'>>,
  lock: Pick<GoalCheckLock, 'payload'> | null | undefined,
): number {
  return lock?.payload.spec.threshold ?? goal.acceptanceCriteria?.threshold ?? 1;
}

/**
 * The facts a YOLO review decision and the merge gate (`autoAcceptedAt`) both read, REBUILT from one stored
 * verdict: nothing a runner passes along is trusted. `reason` is the attempt's review reason (`verify_done.reason`,
 * else the `review_requested` reason); a `missing outcome` there is never waived. Pinned by
 * mission-goal-approval.test.ts ("reviewOf rebuilds the facts") and mission-human-accept-gate.test.ts.
 */
export function reviewFactsOf(
  verdict: Pick<Verdict, 'score' | 'perCriterion' | 'flags'>,
  o: { threshold: number; reason?: string },
): GoalReviewVerdictFacts {
  const f = {
    checks: 0,
    checksPassed: 0,
    checksFailed: 0,
    strongChecks: 0,
    rubricFail: 0,
    rubricUnsettled: 0,
    rubricUnjudged: 0,
  };
  const judged: Array<{ weight: number; score: number }> = [];
  const unjudgedIds: string[] = [];
  const gaps: string[] = [];
  for (const c of verdict.perCriterion) {
    const outcome = outcomeOf(c, o.threshold);
    // The feedback of a YOLO retry (`yoloReviewPolicy`): up to 5 criteria that did not pass.
    if (outcome !== 'pass' && gaps.length < 5)
      gaps.push(`${c.id}: ${c.gap ?? c.status ?? outcome}`);
    if (isRubric(c)) {
      if (outcome === 'fail') f.rubricFail++;
      else if (outcome === 'unsettled') f.rubricUnsettled++;
      // No judge voted at all (a personality with no judge model): nothing could settle it. `accept_unjudged` waives
      // it only when every check passed and the judged score meets the threshold (`yoloReviewPolicy`).
      if (c.status === 'unverifiable' && (c.judges?.length ?? 0) === 0) {
        f.rubricUnjudged++;
        unjudgedIds.push(c.id);
      }
      // As buildVerdict scores an item (verdict.ts): a pass counts its score (1 when absent), anything else 0.
      else judged.push({ weight: 1, score: outcome === 'pass' ? (c.score ?? 1) : 0 });
      continue;
    }
    f.checks++;
    if (c.strength === 'strong') f.strongChecks++;
    if (outcome === 'pass') f.checksPassed++;
    else if (outcome === 'fail') f.checksFailed++;
  }
  const flags = verdict.flags ?? [];
  const reason = o.reason ?? '';
  return {
    score: verdict.score,
    threshold: o.threshold,
    flags,
    tampered: TAMPER_FLAGS.some((t) => flags.includes(t)),
    ...f,
    checksAllPass: f.checks > 0 && f.checksPassed === f.checks,
    missingOutcome: reason.includes('missing outcome'),
    scoreJudged: weightedScore(judged, 1),
    infraFlags: INFRA_REVIEW_FLAGS.filter((x) => flags.includes(x)),
    lockedTestsUnseen: flags.includes('locked_tests_unseen'),
    // Both strings are the verifier's own (`infraReviewReason`, infra-flags.ts; `verifyLocked`, verifier.ts).
    attributionUnknown: reason.includes('junit attribution unknown'),
    baselineMismatch: reason.includes('workspace baseline listing differs from the lock'),
    rubricUnjudgedIds: unjudgedIds,
    gaps,
  };
}
