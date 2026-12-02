// Labelled sessions -> case turns (plan experience-flywheel C2). Pure: no store, no IO.
import {
  CASE_CONTEXT_MESSAGES,
  isExcludedSessionKey,
  MAX_CRITERIA_PER_CASE,
  redactCaseText,
  type SessionCaseTurn,
} from '@ethosagent/learning-inbox';
import type { Session, StoredMessage } from '@ethosagent/types';
import { labelSession } from './labeller';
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

/** Redacted correction criteria for one turn; reversed corrections are never used. */
function correctionCriteria(turnId: string, labels: readonly OutcomeLabel[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const own = labels
    .filter((l) => l.source === 'correction' && !l.reversed && l.messageId === turnId)
    .sort((a, b) => (a.observedAt === b.observedAt ? 0 : a.observedAt < b.observedAt ? -1 : 1));
  for (const l of own) {
    // Evidence is already redacted at write; redacting again keeps criteria safe by construction.
    const evidence = redactCaseText(l.evidence).trim();
    if (evidence === '' || seen.has(evidence)) continue;
    seen.add(evidence);
    out.push(`does not repeat the corrected mistake: ${evidence}`);
  }
  return out.slice(0, MAX_CRITERIA_PER_CASE);
}

/**
 * Clear-outcome turns of one session as case turns. Refuses (returns `[]`) a shared session
 * (R7, `miner.test.ts` "R7 shared session yields no turn"), an excluded session key, and any
 * session whose outcome is not in `MINABLE_OUTCOMES`. Only `success`/`failure` turns at or above
 * `minConfidence` are mined.
 */
export function minedCaseTurns(input: {
  session: Session;
  messages: readonly StoredMessage[];
  turns: readonly TurnOutcome[];
  labels: readonly OutcomeLabel[];
  shared: boolean;
  minConfidence: number;
}): MinedTurn[] {
  const { session, messages, turns, labels } = input;
  if (input.shared) return [];
  if (isExcludedSessionKey(session.key)) return [];
  const sessionLevel = labels.filter((l) => l.messageId === null);
  if (!MINABLE_OUTCOMES.includes(labelSession(turns, sessionLevel).outcome)) return [];

  const plain = messages.filter(isPlainText);
  const byId = new Map(segmentTurns(messages).map((t) => [t.user.id, t.user]));
  const out: MinedTurn[] = [];
  for (const t of turns) {
    if (t.outcome !== 'success' && t.outcome !== 'failure') continue;
    if (t.confidence < input.minConfidence) continue;
    const user = byId.get(t.messageId);
    if (!user || user.content.trim() === '') continue;
    const at = plain.findIndex((m) => m.id === user.id);
    const criteria = t.outcome === 'failure' ? correctionCriteria(t.messageId, labels) : [];
    out.push({
      sessionId: session.id,
      role: t.outcome === 'failure' ? 'failed' : 'succeeded',
      turn: {
        sessionKey: session.key,
        messageId: user.id,
        prompt: user.content,
        context:
          at < 0
            ? []
            : plain.slice(Math.max(0, at - CASE_CONTEXT_MESSAGES), at).map((m) => m.content),
        sourceRefPrefix: 'session-outcome',
        ...(criteria.length > 0 ? { criteria } : {}),
      },
    });
  }
  return out;
}
