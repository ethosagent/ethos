// Pure turn and session outcome aggregation (plan experience-flywheel A3). No store access.
import type { OutcomeLabel, Polarity, SessionOutcome, TurnOutcome, TurnOutcomeKind } from './types';

export const CLEAR_OUTCOME_MIN_CONFIDENCE = 0.7;
export const CONFLICT_FLOOR = 0.5;
const FEEDBACK_CONFIDENCE = 0.95;

function byObserved(a: OutcomeLabel, b: OutcomeLabel): number {
  return a.observedAt < b.observedAt ? -1 : a.observedAt > b.observedAt ? 1 : 0;
}

/**
 * Preflight H6: a `reversal` in turn N neutralises the nearest earlier turn that carries a
 * correction, by setting `reversed = true` on that turn's correction labels. Returns a new
 * array (inputs are not mutated); the caller persists the result. Idempotent.
 */
export function applyReversals(
  labels: readonly OutcomeLabel[],
  userMessageIds: readonly string[],
): OutcomeLabel[] {
  const index = new Map(userMessageIds.map((id, i) => [id, i]));
  const targets = new Set<string>();
  for (const r of labels) {
    if (r.source !== 'reversal' || r.messageId === null) continue;
    const at = index.get(r.messageId);
    if (at === undefined) continue;
    for (let i = at - 1; i >= 0; i--) {
      const id = userMessageIds[i];
      if (id === undefined) continue;
      if (labels.some((l) => l.source === 'correction' && l.messageId === id)) {
        targets.add(id);
        break;
      }
    }
  }
  return labels.map((l) =>
    l.source === 'correction' && l.messageId !== null && targets.has(l.messageId) && !l.reversed
      ? { ...l, reversed: true }
      : { ...l },
  );
}

function maxConfidence(labels: readonly OutcomeLabel[], polarity: Polarity): number {
  let m = 0;
  for (const l of labels) if (l.polarity === polarity && l.confidence > m) m = l.confidence;
  return m;
}

/** One outcome per user message, in order. Reversal labels and reversed corrections never aggregate. */
export function labelTurns(
  labels: readonly OutcomeLabel[],
  userMessageIds: readonly string[],
): TurnOutcome[] {
  const resolved = applyReversals(labels, userMessageIds);
  const first = userMessageIds[0];
  return userMessageIds.map((messageId) => {
    const own = resolved.filter((l) => l.messageId === messageId);
    const labelIds = own.map((l) => l.id);
    const feedback = own.filter((l) => l.source === 'user_feedback').sort(byObserved);
    const latest = feedback[feedback.length - 1];
    if (latest) {
      return { messageId, outcome: latest.polarity, confidence: FEEDBACK_CONFIDENCE, labelIds };
    }
    const counted = own.filter(
      (l) =>
        l.source !== 'reversal' &&
        !(l.source === 'correction' && (l.reversed || messageId === first)),
    );
    const s = maxConfidence(counted, 'success');
    const f = maxConfidence(counted, 'failure');
    const peak = Math.max(s, f);
    let outcome: TurnOutcomeKind = 'unclear';
    if (s >= CONFLICT_FLOOR && f >= CONFLICT_FLOOR) outcome = 'mixed';
    else if (peak >= CLEAR_OUTCOME_MIN_CONFIDENCE) outcome = s >= f ? 'success' : 'failure';
    return { messageId, outcome, confidence: peak, labelIds };
  });
}

export function labelSession(
  turns: readonly TurnOutcome[],
  sessionLevel: readonly OutcomeLabel[],
): { outcome: SessionOutcome; confidence: number } {
  const verdicts = sessionLevel
    .filter((l) => l.source === 'goal_verdict' && l.confidence >= CLEAR_OUTCOME_MIN_CONFIDENCE)
    .sort(byObserved);
  const verdict = verdicts[verdicts.length - 1];
  if (verdict) return { outcome: verdict.polarity, confidence: verdict.confidence };

  if (turns.some((t) => t.outcome === 'mixed')) {
    return { outcome: 'mixed', confidence: Math.max(...turns.map((t) => t.confidence)) };
  }
  const clear = turns.filter((t) => t.outcome === 'success' || t.outcome === 'failure');
  if (clear.length === 0) return { outcome: 'unclear', confidence: 0 };
  const confidence = Math.max(...clear.map((t) => t.confidence));
  const firstFail = clear.findIndex((t) => t.outcome === 'failure');
  const lastSuccess = clear.map((t) => t.outcome).lastIndexOf('success');
  if (firstFail === -1) return { outcome: 'success', confidence };
  if (lastSuccess === -1) return { outcome: 'failure', confidence };
  // Failure then a later success = recovered. A success followed only by failure is
  // ambiguous, so it is `mixed` (never mined, never counted).
  return { outcome: lastSuccess > firstFail ? 'recovered' : 'mixed', confidence };
}
