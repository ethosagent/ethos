// Outcome signal sources (plan experience-flywheel A4). Each source is pure over its window and
// its injected reader: no session-sqlite or goal-runner import (dependency law).
import type { GoalAttempt, GoalStatus, StoredMessage } from '@ethosagent/types';
import { detectAll, evidenceOf } from './text-signals';
import type { OutcomeSignal, OutcomeSignalSource, SignalWindow } from './types';

const RETRY_WINDOW_MS = 10 * 60 * 1000;
const RETRY_CONFIDENCE = 0.6;
const TOOL_ERROR_CONFIDENCE = 0.5;
const TOOL_ERROR_MIN = 2;
const UNDO_CONFIDENCE = 0.8;
const GOAL_COMMAND_CONFIDENCE = 0.9;
const GOAL_LLM_CONFIDENCE = 0.75;
const GOAL_EXHAUSTED_CONFIDENCE = 0.8;
const FEEDBACK_CONFIDENCE = 0.95;

/** Every undone (soft-deleted) user row of the session. */
export type UndoRead = (sessionId: string) => Promise<StoredMessage[]>;

export interface FeedbackRow {
  messageId: string;
  rating: 'up' | 'down' | 'cleared';
  note?: string;
  createdAt: string;
}
/** The latest rating per message; `SQLiteExperienceStore.latestFeedback` fits. */
export type FeedbackRead = (sessionId: string) => FeedbackRow[] | Promise<FeedbackRow[]>;

/**
 * The goal's last attempt plus the goal's own status. `GoalAttempt` has no converged/exhausted
 * state (that is `Goal.status`), so the wiring adapter over `GoalStore.list()` + `getAttempts()`
 * supplies both; this module only defines the injected shape.
 */
export type GoalVerdictRead = (
  sessionKey: string,
) => Promise<{ attempt: GoalAttempt; goalStatus: GoalStatus } | null>;

/** A turn opens at a user row and holds every row up to the next user row. */
interface Turn {
  user: StoredMessage;
  rows: StoredMessage[];
}

function segmentTurns(messages: readonly StoredMessage[]): Turn[] {
  const starts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  return starts.map((a, k) => ({
    user: messages[a] as StoredMessage,
    rows: messages.slice(a, starts[k + 1] ?? messages.length),
  }));
}

const iso = (m: StoredMessage): string => m.timestamp.toISOString();

/**
 * One tool-error signal per turn: a tool with >= 2 recorded errors and no recorded success after
 * its last error. Per-tool is a deliberate precision choice (a success of tool B does not clear
 * tool A); results without a `toolName` share one bucket. `isError === undefined` is "not
 * recorded": neither an error nor a success.
 */
function toolErrorSignal(turn: Turn): Pick<OutcomeSignal, 'evidence' | 'observedAt'> | null {
  const byTool = new Map<string, { errors: number; lastError: Date; lastOk: number; at: number }>();
  turn.rows.forEach((r, i) => {
    if (r.role !== 'tool_result' || r.isError === undefined) return;
    const tool = r.toolName ?? 'unknown';
    const t = byTool.get(tool) ?? { errors: 0, lastError: r.timestamp, lastOk: -1, at: -1 };
    if (r.isError) {
      t.errors += 1;
      t.lastError = r.timestamp;
      t.at = i;
    } else t.lastOk = i;
    byTool.set(tool, t);
  });
  const failing = [...byTool.entries()].filter(
    ([, t]) => t.errors >= TOOL_ERROR_MIN && t.lastOk < t.at,
  );
  if (failing.length === 0) return null;
  const latest = failing.reduce((a, b) => (b[1].at > a[1].at ? b : a));
  return {
    evidence: evidenceOf(`tool errors: ${failing.map(([tool]) => tool).join(', ')}`),
    observedAt: latest[1].lastError.toISOString(),
  };
}

/** Corrections, approvals, reversals, retries and tool errors, read from the transcript alone. */
export function transcriptSource(): OutcomeSignalSource {
  return {
    id: 'transcript',
    async collect(w) {
      const sessionId = w.session.id;
      const out: OutcomeSignal[] = [];
      const signal = (
        s: Omit<OutcomeSignal, 'sessionId' | 'observedAt'> & { observedAt: string },
      ): void => {
        out.push({ sessionId, ...s });
      };
      const turns = segmentTurns(w.messages);
      let prevText = '';
      turns.forEach((turn, k) => {
        const msg = turn.user;
        const text = msg.content.trim().toLowerCase();
        const toolErr = toolErrorSignal(turn);
        if (toolErr) {
          signal({
            source: 'tool_error',
            messageId: msg.id,
            polarity: 'failure',
            confidence: TOOL_ERROR_CONFIDENCE,
            ...toolErr,
          });
        }
        const prev = turns[k - 1]?.user;
        // The first user message has no previous turn: its follow-up signals have nowhere to go.
        if (prev) {
          const found = detectAll(msg.content);
          const at = iso(msg);
          // Follow-ups in user message k+1 label turn k. A reversal does too; `applyReversals`
          // (labeller) resolves which earlier corrected turn it neutralises.
          if (found.correction) {
            signal({
              source: 'correction',
              messageId: prev.id,
              polarity: 'failure',
              confidence: found.correction.confidence,
              evidence: found.correction.evidence,
              correctionKey: found.correction.key,
              observedAt: at,
            });
          }
          if (found.approval) {
            signal({
              source: 'approval',
              messageId: prev.id,
              polarity: 'success',
              confidence: found.approval.confidence,
              evidence: found.approval.evidence,
              observedAt: at,
            });
          }
          if (found.reversal) {
            signal({
              source: 'reversal',
              messageId: prev.id,
              polarity: 'success',
              confidence: found.reversal.confidence,
              evidence: found.reversal.evidence,
              observedAt: at,
            });
          }
          // A repeated "thanks" is courtesy, not a retry; empty messages never repeat.
          const repeated = text !== '' && text === prevText && !found.approval;
          if (repeated && msg.timestamp.getTime() - prev.timestamp.getTime() <= RETRY_WINDOW_MS) {
            signal({
              source: 'retry',
              messageId: prev.id,
              polarity: 'failure',
              confidence: RETRY_CONFIDENCE,
              evidence: evidenceOf(msg.content),
              observedAt: at,
            });
          }
        }
        prevText = text;
      });
      return out;
    },
  };
}

/**
 * `/undo` soft-deletes whole turns; each undone user message is a failure for its turn. `read`
 * returns every undone row of the session (C5 rebuilds labels per whole session), and
 * `observedAt` is the message's own timestamp, not the time of the undo.
 */
export function undoSource(read: UndoRead): OutcomeSignalSource {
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
        evidence: evidenceOf(`undone: ${m.content}`),
        observedAt: iso(m),
      }));
    },
  };
}

/**
 * Policy lives here, per the A4 signal table: converged (`completed`) is 0.9 with any `command`
 * criterion else 0.75; `exhausted` is a 0.8 failure; any `substring` criterion, a missing verdict
 * or any other status is no signal. Cross-reference: goal-runner `usesSubstringFallback` /
 * `isPlateau` treat substring scoring the same way.
 */
export function goalVerdictSource(read: GoalVerdictRead): OutcomeSignalSource {
  return {
    id: 'goal_verdict',
    async collect(w) {
      const found = await read(w.session.key);
      const verdict = found?.attempt.verdict;
      if (!found || !verdict) return [];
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
          evidence: evidenceOf(`goal ${found.goalStatus}, score ${verdict.score}`),
          observedAt: new Date(at).toISOString(),
        },
      ];
    },
  };
}

/** Thumbs up/down attach to the turn containing the rated message; `cleared` is no signal. */
export function feedbackSource(read: FeedbackRead): OutcomeSignalSource {
  return {
    id: 'feedback',
    async collect(w: SignalWindow) {
      const rows = await read(w.session.id);
      if (rows.length === 0) return [];
      const turnIdOf = new Map<string, string>();
      for (const t of segmentTurns(w.messages))
        for (const r of t.rows) turnIdOf.set(r.id, t.user.id);
      const out: OutcomeSignal[] = [];
      for (const f of rows) {
        const turn = turnIdOf.get(f.messageId);
        if (f.rating === 'cleared' || !turn) continue;
        out.push({
          source: 'user_feedback',
          sessionId: w.session.id,
          messageId: turn,
          polarity: f.rating === 'up' ? 'success' : 'failure',
          confidence: FEEDBACK_CONFIDENCE,
          evidence: evidenceOf(f.note ?? `thumbs ${f.rating}`),
          observedAt: f.createdAt,
        });
      }
      return out;
    },
  };
}
