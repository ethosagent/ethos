// Pure turn and session outcome aggregation (plan experience-flywheel A3). No store access.
import type { OutcomeLabel, Polarity, SessionOutcome, TurnOutcome, TurnOutcomeKind } from './types';

/**
 * Minimum confidence for a clear turn or session outcome. Intentionally independent of the
 * detector confidences in text-signals.ts (they happen to equal it today; do not couple them).
 */
export const CLEAR_OUTCOME_MIN_CONFIDENCE = 0.7;
export const CONFLICT_FLOOR = 0.5;
const FEEDBACK_CONFIDENCE = 0.95;

/** Latest label by observedAt; ties break on id so the result never depends on input order. */
function latest(labels: readonly OutcomeLabel[]): OutcomeLabel | undefined {
  let best: OutcomeLabel | undefined;
  for (const l of labels) {
    if (
      !best ||
      l.observedAt > best.observedAt ||
      (l.observedAt === best.observedAt && l.id.localeCompare(best.id) > 0)
    ) {
      best = l;
    }
  }
  return best;
}

function groupByMessage(labels: readonly OutcomeLabel[]): Map<string, OutcomeLabel[]> {
  const byMessage = new Map<string, OutcomeLabel[]>();
  for (const l of labels) {
    if (l.messageId === null) continue;
    const bucket = byMessage.get(l.messageId);
    if (bucket) bucket.push(l);
    else byMessage.set(l.messageId, [l]);
  }
  return byMessage;
}

/**
 * Preflight H6 / R1: a correction is neutralised (`reversed = true`, the persisted marker the
 * caller stores and E1 reads) when the user (a) sends a `reversal` in a LATER turn, which targets
 * the nearest earlier corrected turn however far back it is, or (b) whose latest `user_feedback`
 * on the corrected turn is a thumbs-up. A reversal in the SAME turn as a correction does not
 * neutralise it (the detector already lets a reversal beat a correction in one message).
 * Returns a new array; unchanged labels keep their reference. Idempotent.
 */
export function applyReversals(
  labels: readonly OutcomeLabel[],
  userMessageIds: readonly string[],
): OutcomeLabel[] {
  const byMessage = groupByMessage(labels);
  const corrected = new Set<string>();
  for (const [id, own] of byMessage)
    if (own.some((l) => l.source === 'correction')) corrected.add(id);
  const index = new Map(userMessageIds.map((id, i) => [id, i]));
  const targets = new Set<string>();
  for (const [id, own] of byMessage) {
    const at = index.get(id);
    if (at === undefined) continue;
    if (latest(own.filter((l) => l.source === 'user_feedback'))?.polarity === 'success') {
      targets.add(id);
    }
    if (!own.some((l) => l.source === 'reversal')) continue;
    for (let i = at - 1; i >= 0; i--) {
      const prior = userMessageIds[i];
      if (prior !== undefined && corrected.has(prior)) {
        targets.add(prior);
        break;
      }
    }
  }
  return labels.map((l) =>
    l.source === 'correction' && l.messageId !== null && targets.has(l.messageId)
      ? l.reversed
        ? l
        : { ...l, reversed: true }
      : l,
  );
}

function maxConfidence(labels: readonly OutcomeLabel[], polarity: Polarity): number {
  let m = 0;
  for (const l of labels) if (l.polarity === polarity && l.confidence > m) m = l.confidence;
  return m;
}

/**
 * One outcome per user message, in order. Reversal labels and reversed corrections never
 * aggregate. `unclear` and `mixed` turns carry confidence = max(s, f): consumers must check
 * `outcome`, not confidence alone.
 */
export function labelTurns(
  labels: readonly OutcomeLabel[],
  userMessageIds: readonly string[],
): TurnOutcome[] {
  const byMessage = groupByMessage(applyReversals(labels, userMessageIds));
  const first = userMessageIds[0];
  return userMessageIds.map((messageId) => {
    const own = byMessage.get(messageId) ?? [];
    const labelIds = own.map((l) => l.id);
    const feedback = latest(own.filter((l) => l.source === 'user_feedback'));
    if (feedback) {
      return { messageId, outcome: feedback.polarity, confidence: FEEDBACK_CONFIDENCE, labelIds };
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

/** `unclear`/`mixed` carry max turn confidence; check `outcome`, not confidence alone. */
export function labelSession(
  turns: readonly TurnOutcome[],
  sessionLevel: readonly OutcomeLabel[],
): { outcome: SessionOutcome; confidence: number } {
  const verdict = latest(
    sessionLevel.filter(
      (l) => l.source === 'goal_verdict' && l.confidence >= CLEAR_OUTCOME_MIN_CONFIDENCE,
    ),
  );
  if (verdict) return { outcome: verdict.polarity, confidence: verdict.confidence };

  let anyMixed = false;
  let hasFailure = false;
  let hasSuccess = false;
  let lastClear: TurnOutcomeKind = 'unclear';
  let clearMax = 0;
  let allMax = 0;
  for (const t of turns) {
    allMax = Math.max(allMax, t.confidence);
    if (t.outcome === 'mixed') anyMixed = true;
    if (t.outcome !== 'success' && t.outcome !== 'failure') continue;
    if (t.outcome === 'failure') hasFailure = true;
    else hasSuccess = true;
    lastClear = t.outcome;
    clearMax = Math.max(clearMax, t.confidence);
  }
  if (anyMixed) return { outcome: 'mixed', confidence: allMax };
  if (!hasFailure && !hasSuccess) return { outcome: 'unclear', confidence: 0 };
  if (!hasFailure) return { outcome: 'success', confidence: clearMax };
  if (!hasSuccess) return { outcome: 'failure', confidence: clearMax };
  // Recovered = a clear failure and the LAST clear turn is a success. Anything else with both
  // polarities is ambiguous, so `mixed` (never mined, never counted).
  return { outcome: lastClear === 'success' ? 'recovered' : 'mixed', confidence: clearMax };
}
