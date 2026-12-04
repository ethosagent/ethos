// Labelled sessions -> case turns (plan experience-flywheel C2). Pure: no store, no IO.
import {
  CASE_CONTEXT_MESSAGES,
  isExcludedSessionKey,
  SESSION_EXTRA_CRITERIA,
  type SessionCaseTurn,
} from '@ethosagent/learning-inbox';
import type { Session, StoredMessage } from '@ethosagent/types';
import { applyReversals } from './labeller';
import { segmentTurns } from './sources';
import type { OutcomeLabel, SessionOutcome, TurnOutcome } from './types';

/** Session outcomes worth mining. `mixed` and `unclear` are never mined (A3 rulings). */
export const MINABLE_OUTCOMES: readonly SessionOutcome[] = ['success', 'failure', 'recovered'];

export interface MinedTurn {
  turn: SessionCaseTurn;
  sessionId: string;
  role: 'failed' | 'succeeded';
}

const isPlainText = (m: StoredMessage): boolean =>
  (m.role === 'user' || m.role === 'assistant') && m.content.trim().length > 0;

/** Latest first: observedAt descending, ties on id descending (the labeller's `latest` rule). */
const newestFirst = (a: OutcomeLabel, b: OutcomeLabel): number =>
  a.observedAt === b.observedAt
    ? a.id < b.id
      ? 1
      : a.id > b.id
        ? -1
        : 0
    : a.observedAt < b.observedAt
      ? 1
      : -1;

/**
 * Clear-outcome turns of one session as case turns. `sessionOutcome` is the caller's stored
 * outcome; only `MINABLE_OUTCOMES` are mined. Only `success`/`failure` turns at or above
 * `minConfidence` are mined.
 *
 * Reversals are resolved here (`applyReversals`), never trusted from the caller's `reversed`
 * flag. A failed turn's criterion is its most recent live correction's `evidence`, capped at
 * `SESSION_EXTRA_CRITERIA`. Redaction is enforced upstream, not here: evidence is redacted when
 * the label is written (`evidenceOf` in text-signals.ts) and `freezeCase` redacts criteria
 * (`extensions/learning-inbox/src/__tests__/cases-redacted.test.ts`). The miner never reads raw
 * message text for criteria.
 *
 * R7 has two enforcers: the early return here (`miner.test.ts` "R7 shared session yields no
 * turn") and `caseFromSessionTurn` (cases.ts), which refuses a turn whose `shared` is set; every
 * mined turn carries `input.shared` (`miner.test.ts` "mined turns carry the shared flag"). A
 * per-turn shared flag inside a private session is not visible here; the caller must filter it.
 */
export function minedCaseTurns(input: {
  session: Session;
  messages: readonly StoredMessage[];
  turns: readonly TurnOutcome[];
  labels: readonly OutcomeLabel[];
  sessionOutcome: SessionOutcome;
  shared: boolean;
  minConfidence: number;
}): MinedTurn[] {
  const { session, messages, turns } = input;
  if (input.shared || isExcludedSessionKey(session.key)) return [];
  if (!MINABLE_OUTCOMES.includes(input.sessionOutcome)) return [];

  const userIds = messages.filter((m) => m.role === 'user').map((m) => m.id);
  const corrections = new Map<string, OutcomeLabel[]>();
  for (const l of applyReversals(input.labels, userIds)) {
    if (l.source !== 'correction' || l.reversed || l.messageId === null) continue;
    const bucket = corrections.get(l.messageId);
    if (bucket) bucket.push(l);
    else corrections.set(l.messageId, [l]);
  }
  const plain = messages.filter(isPlainText);
  const plainAt = new Map(plain.map((m, i) => [m.id, i]));
  const userById = new Map(segmentTurns(messages).map((t) => [t.user.id, t.user]));

  const out: MinedTurn[] = [];
  for (const t of turns) {
    if (t.outcome !== 'success' && t.outcome !== 'failure') continue;
    if (t.confidence < input.minConfidence) continue;
    const user = userById.get(t.messageId);
    if (!user || user.content.trim() === '') continue;
    const at = plainAt.get(user.id);
    const seen = new Set<string>();
    const criteria =
      t.outcome === 'failure'
        ? [...(corrections.get(t.messageId) ?? [])]
            .sort(newestFirst)
            .map((l) => l.evidence.trim())
            .filter((e) => e !== '' && !seen.has(e) && seen.add(e))
            .slice(0, SESSION_EXTRA_CRITERIA)
            .map((e) => `does not repeat the corrected mistake: ${e}`)
        : [];
    out.push({
      sessionId: session.id,
      role: t.outcome === 'failure' ? 'failed' : 'succeeded',
      turn: {
        sessionKey: session.key,
        messageId: user.id,
        prompt: user.content,
        context:
          at === undefined
            ? []
            : plain.slice(Math.max(0, at - CASE_CONTEXT_MESSAGES), at).map((m) => m.content),
        shared: input.shared,
        sourceRefPrefix: 'session-outcome',
        ...(criteria.length > 0 ? { criteria } : {}),
      },
    });
  }
  return out;
}
