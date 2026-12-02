// Outcome signal sources (plan experience-flywheel A4). Each source is pure over its window and
// its injected reader: no session-sqlite or goal-runner import (dependency law).
import { redactPii, redactString } from '@ethosagent/safety-redact';
import type { GoalAttempt, GoalStatus, StoredMessage } from '@ethosagent/types';
import type { SQLiteExperienceStore } from './store';
import { detectAll } from './text-signals';
import type { OutcomeSignal, OutcomeSignalSource, SignalWindow } from './types';

const EVIDENCE_MAX = 200;
const RETRY_WINDOW_MS = 10 * 60 * 1000;
const RETRY_CONFIDENCE = 0.6;
const TOOL_ERROR_CONFIDENCE = 0.5;
const TOOL_ERROR_MIN = 2;
const UNDO_CONFIDENCE = 0.8;
const GOAL_COMMAND_CONFIDENCE = 0.9;
const GOAL_LLM_CONFIDENCE = 0.75;
const GOAL_EXHAUSTED_CONFIDENCE = 0.8;
const FEEDBACK_CONFIDENCE = 0.95;

function evidence(text: string): string {
  return redactPii(redactString(text)).slice(0, EVIDENCE_MAX);
}

const iso = (m: StoredMessage): string => m.timestamp.toISOString();

/** Rows of one turn: from user message `i` up to (excluding) the next user message. */
function turnRows(messages: readonly StoredMessage[], userAt: number, nextUserAt: number) {
  return messages.slice(userAt, nextUserAt < 0 ? messages.length : nextUserAt);
}

/** Tool-error turns: >= 2 errored results for one tool and no later recorded success for it. */
function toolErrorSignal(
  w: SignalWindow,
  rows: readonly StoredMessage[],
  turnId: string,
): OutcomeSignal | null {
  const byTool = new Map<string, { errors: number; lastError: number; lastOk: number }>();
  rows.forEach((r, i) => {
    // isError undefined means "not recorded": neither an error nor a success.
    if (r.role !== 'tool_result' || r.isError === undefined) return;
    const tool = r.toolName ?? 'unknown';
    const t = byTool.get(tool) ?? { errors: 0, lastError: -1, lastOk: -1 };
    if (r.isError) {
      t.errors += 1;
      t.lastError = i;
    } else t.lastOk = i;
    byTool.set(tool, t);
  });
  const failing = [...byTool.entries()]
    .filter(([, t]) => t.errors >= TOOL_ERROR_MIN && t.lastOk < t.lastError)
    .sort(([, a], [, b]) => a.lastError - b.lastError);
  const last = failing[failing.length - 1];
  if (!last) return null;
  const row = rows[last[1].lastError];
  return {
    source: 'tool_error',
    sessionId: w.session.id,
    messageId: turnId,
    polarity: 'failure',
    confidence: TOOL_ERROR_CONFIDENCE,
    evidence: evidence(`tool errors: ${failing.map(([tool]) => tool).join(', ')}`),
    observedAt: row ? iso(row) : w.windowEnd,
  };
}

/** Corrections, approvals, reversals, retries and tool errors, read from the transcript alone. */
export function transcriptSource(): OutcomeSignalSource {
  return {
    id: 'transcript',
    async collect(w) {
      const out: OutcomeSignal[] = [];
      const userAt: number[] = [];
      w.messages.forEach((m, i) => {
        if (m.role === 'user') userAt.push(i);
      });
      const sessionId = w.session.id;
      // Turn indexes (into userAt) that carry a correction, for reversal targeting.
      const correctedTurns: number[] = [];
      for (let k = 0; k < userAt.length; k++) {
        const at = userAt[k] as number;
        const msg = w.messages[at] as StoredMessage;
        const turn = turnRows(w.messages, at, userAt[k + 1] ?? -1);
        const toolErr = toolErrorSignal(w, turn, msg.id);
        if (toolErr) out.push(toolErr);
        if (k === 0) continue; // no previous turn to attach a follow-up signal to
        const prev = w.messages[userAt[k - 1] as number] as StoredMessage;
        const found = detectAll(msg.content);
        if (found.correction) {
          correctedTurns.push(k - 1);
          out.push({
            source: 'correction',
            sessionId,
            messageId: prev.id,
            polarity: 'failure',
            confidence: found.correction.confidence,
            evidence: found.correction.evidence,
            correctionKey: found.correction.key,
            observedAt: iso(msg),
          });
        }
        if (found.approval) {
          out.push({
            source: 'approval',
            sessionId,
            messageId: prev.id,
            polarity: 'success',
            confidence: found.approval.confidence,
            evidence: found.approval.evidence,
            observedAt: iso(msg),
          });
        }
        if (found.reversal) {
          const target = correctedTurns[correctedTurns.length - 1];
          const targetMsg = target === undefined ? undefined : w.messages[userAt[target] as number];
          if (targetMsg) {
            out.push({
              source: 'reversal',
              sessionId,
              messageId: targetMsg.id,
              polarity: 'success',
              confidence: found.reversal.confidence,
              evidence: found.reversal.evidence,
              observedAt: iso(msg),
            });
          }
        }
        const same = msg.content.trim().toLowerCase() === prev.content.trim().toLowerCase();
        if (same && msg.timestamp.getTime() - prev.timestamp.getTime() <= RETRY_WINDOW_MS) {
          out.push({
            source: 'retry',
            sessionId,
            messageId: prev.id,
            polarity: 'failure',
            confidence: RETRY_CONFIDENCE,
            evidence: evidence(msg.content),
            observedAt: iso(msg),
          });
        }
      }
      return out;
    },
  };
}

/** `/undo` soft-deletes whole turns; each undone user message is a failure for its turn. */
export function undoSource(
  read: (sessionId: string) => Promise<StoredMessage[]>,
): OutcomeSignalSource {
  return {
    id: 'undo',
    async collect(w) {
      const undone = await read(w.session.id);
      return undone.map((m) => ({
        source: 'undo',
        sessionId: w.session.id,
        messageId: m.id,
        polarity: 'failure',
        confidence: UNDO_CONFIDENCE,
        evidence: evidence(`undone: ${m.content}`),
        observedAt: iso(m),
      }));
    },
  };
}

/**
 * The goal's last attempt plus the goal's own status. `GoalAttempt` has no converged/exhausted
 * state (that is `Goal.status`), so the wiring adapter over `GoalStore.list()` + `getAttempts()`
 * supplies both; this module only defines the injected shape.
 */
export type GoalVerdictRead = (
  sessionKey: string,
) => Promise<{ attempt: GoalAttempt; goalStatus: GoalStatus } | null>;

export function goalVerdictSource(read: GoalVerdictRead): OutcomeSignalSource {
  return {
    id: 'goal_verdict',
    async collect(w) {
      const found = await read(w.session.key);
      const verdict = found?.attempt.verdict;
      if (!found || !verdict) return [];
      // Substring-checked verdicts are the no-judge fallback and carry no signal (as `isPlateau`).
      if (verdict.perCriterion.some((c) => c.method === 'substring')) return [];
      let polarity: 'success' | 'failure';
      let confidence: number;
      if (found.goalStatus === 'completed') {
        polarity = 'success';
        confidence = verdict.perCriterion.some((c) => c.method === 'command')
          ? GOAL_COMMAND_CONFIDENCE
          : GOAL_LLM_CONFIDENCE;
      } else if (found.goalStatus === 'exhausted') {
        polarity = 'failure';
        confidence = GOAL_EXHAUSTED_CONFIDENCE;
      } else return [];
      const at = found.attempt.completedAt ?? found.attempt.startedAt;
      return [
        {
          source: 'goal_verdict',
          sessionId: w.session.id,
          messageId: null,
          polarity,
          confidence,
          evidence: evidence(`goal ${found.goalStatus}, score ${verdict.score}`),
          observedAt: new Date(at).toISOString(),
        },
      ];
    },
  };
}

/** Thumbs up/down attach to the turn containing the rated message; `cleared` is no signal. */
export function feedbackSource(
  store: Pick<SQLiteExperienceStore, 'latestFeedback'>,
): OutcomeSignalSource {
  return {
    id: 'feedback',
    async collect(w) {
      const turnOf = new Map<string, string>();
      let openTurn: string | null = null;
      for (const m of w.messages) {
        if (m.role === 'user') openTurn = m.id;
        if (openTurn) turnOf.set(m.id, openTurn);
      }
      const out: OutcomeSignal[] = [];
      for (const f of store.latestFeedback(w.session.id)) {
        const turn = turnOf.get(f.messageId);
        if (f.rating === 'cleared' || !turn) continue;
        out.push({
          source: 'user_feedback',
          sessionId: w.session.id,
          messageId: turn,
          polarity: f.rating === 'up' ? 'success' : 'failure',
          confidence: FEEDBACK_CONFIDENCE,
          evidence: evidence(f.note ?? `thumbs ${f.rating}`),
          observedAt: f.createdAt,
        });
      }
      return out;
    },
  };
}
