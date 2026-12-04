import type { Goal, GoalStore, GoalVerificationStore } from '@ethosagent/types';
import type { ReviewView } from '@ethosagent/wiring';

// What `ethos goals review` and `/goal review` share: how a needs_review goal is shown and how a decision is
// reported. Reading the review is `readReview` (extensions/goal-verifier, the same call the web makes), and
// the decision is `GoalReviewService.decideReview`, injected; nothing here writes goal status.

export type GoalReviewReader = Pick<GoalStore, 'get' | 'getAttempts' | 'getEvents'> &
  Pick<GoalVerificationStore, 'listEvidence'>;

export type ReviewDecisionKind = 'accept' | 'reject' | 'retry';

export const REVIEW_DECISIONS: readonly ReviewDecisionKind[] = ['accept', 'reject', 'retry'];

export function isReviewDecision(word: string | undefined): word is ReviewDecisionKind {
  return REVIEW_DECISIONS.some((k) => k === word);
}

/** The review as lines: why it is parked, each criterion that did not pass, the evidence to read. */
export function formatReview(goal: Goal, view: ReviewView, decideHint: string): string[] {
  const lines = [
    `Goal ${goal.id}  "${goal.title}"   needs review (attempt ${view.attemptN} of ${goal.maxAttempts})`,
    `  Why: ${view.reason}`,
  ];
  const open = (view.verdict?.perCriterion ?? []).filter((c) => c.status !== 'pass');
  if (view.verdict) lines.push(`  Score: ${view.verdict.score.toFixed(2)}`);
  for (const c of open) {
    lines.push(`  ${(c.status ?? 'fail').padEnd(12)} ${c.id}  ${c.evidence}`);
  }
  if (view.evidence.length > 0) {
    lines.push('  Evidence:');
    for (const e of view.evidence)
      lines.push(`    ${e.id}  ${e.kind}  (${e.producer}, ${e.bytes} bytes)`);
  }
  lines.push(`Decide with: ${decideHint}`);
  return lines;
}

/** One sentence for the person who decided: what happened to the goal. */
export function reviewOutcome(goal: Goal, kind: ReviewDecisionKind): string {
  if (kind === 'retry' && goal.status === 'needs_review') {
    return `Retry recorded for goal ${goal.id}: the next attempt starts when an Ethos host picks it up.`;
  }
  if (kind === 'retry') return `No attempts left: goal ${goal.id} is ${goal.status}.`;
  return `Goal ${goal.id} is ${goal.status}.`;
}
