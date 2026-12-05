import { isHiddenCodePoint } from '@ethosagent/surface-kit';
import type { Goal, GoalStore, GoalVerificationStore } from '@ethosagent/types';
import type { ReviewView } from '@ethosagent/wiring';

// What `ethos goals review` and `/goal review` share: how a needs_review goal is shown and how a decision is
// reported. Reading the review is `readReview` (extensions/goal-verifier, the same call the web makes), and
// the decision is `GoalReviewService.decideReview`, injected; nothing here writes goal status.

/**
 * Text a worker or judge wrote, made safe to print to a terminal: every control character (ESC, BEL, C1),
 * bidi override and zero-width code point is dropped (`isHiddenCodePoint`, @ethosagent/surface-kit), tab and
 * newline kept. Without its ESC an escape sequence is inert text, so the terminal never acts on it.
 * Pinned by __tests__/goal-terminal-safety.test.ts.
 */
export function plain(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0x09 || cp === 0x0a || !isHiddenCodePoint(cp)) out += ch;
  }
  return out;
}

/**
 * `plain` for a field printed on ONE line: newlines and tabs become a space, so a worker-written value can
 * never start a forged output line. Pinned by __tests__/goals-evidence-lines.test.ts.
 */
export function oneLine(text: string): string {
  return plain(text).replace(/[\t\n]+/g, ' ');
}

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
    `Goal ${goal.id}  "${oneLine(goal.title)}"   needs review (attempt ${view.attemptN} of ${goal.maxAttempts})`,
    `  Why: ${oneLine(view.reason)}`,
  ];
  const open = (view.verdict?.perCriterion ?? []).filter((c) => c.status !== 'pass');
  if (view.verdict) lines.push(`  Score: ${view.verdict.score.toFixed(2)}`);
  for (const c of open) {
    lines.push(
      `  ${oneLine(c.status ?? 'fail').padEnd(12)} ${oneLine(c.id)}  ${oneLine(c.evidence)}`,
    );
  }
  if (view.evidence.length > 0) {
    lines.push('  Evidence:');
    for (const e of view.evidence)
      lines.push(`    ${e.id}  ${e.kind}  (${e.producer}, ${e.bytes} bytes)`);
  }
  lines.push(
    view.pendingRetry
      ? 'Retry recorded: the next attempt starts when an Ethos host picks it up.'
      : `Decide with: ${decideHint}`,
  );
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
