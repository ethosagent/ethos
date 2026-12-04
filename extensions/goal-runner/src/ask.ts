import { randomBytes } from 'node:crypto';
import { GOAL_LIVE_STATUSES, type GoalEvent, type GoalStore } from '@ethosagent/types';

/** What `askGoal` returns. `question-pending` carries the unanswered question's id. */
export type AskResult =
  | { ok: true; qid: string }
  | { ok: false; reason: 'goal-not-running' }
  | { ok: false; reason: 'question-pending'; qid: string };

export interface AskOptions {
  /** Question-id generator; injected by tests. Must return `q_<something short>`. */
  newQid?: () => string;
}

/** Statuses `GoalRunner.steer` accepts (`GOAL_LIVE_STATUSES`); any other is `goal-not-running`. */
const ASKABLE: ReadonlySet<string> = new Set<string>(GOAL_LIVE_STATUSES);

const QUESTION_RE = /^\[QUESTION (q_[^\]\s]+)\]/;

function defaultQid(): string {
  return `q_${randomBytes(3).toString('hex')}`;
}

const ANSWER_HINT = " Answer from this goal's own workspace";

/** The steer text for a question. The runner prefixes `[USER STEER] `. */
export function formatQuestion(qid: string, text: string): string {
  return `[QUESTION ${qid}] ${text}${ANSWER_HINT} in your next reply, starting the answer with "ANSWER ${qid}:", then continue the goal.`;
}

/**
 * The goal's answer to `qid`: the text after `ANSWER <qid>:` in the first
 * `turn_text` event that follows the question's `steer` event. `null` when the
 * question was never asked or no later turn carries the marker.
 */
export function findAnswer(events: readonly GoalEvent[], qid: string): string | null {
  const asked = events.findIndex(
    (e) =>
      e.eventType === 'steer' && String(e.payload.message ?? '').startsWith(`[QUESTION ${qid}]`),
  );
  if (asked < 0) return null;
  const marker = `ANSWER ${qid}:`;
  for (const e of events.slice(asked + 1)) {
    if (e.eventType !== 'turn_text') continue;
    const text = String(e.payload.text ?? '');
    const at = text.indexOf(marker);
    if (at >= 0) return text.slice(at + marker.length).trim();
  }
  return null;
}

/** Events that close an attempt: a judge or gate rejection (a retry follows), or the goal's end. */
const ATTEMPT_END: ReadonlySet<string> = new Set(['complete_rejected', 'done']);
/** Events that open an attempt (`run_start` and `plan_ready` precede attempt 1). */
const ATTEMPT_OPEN: ReadonlySet<string> = new Set(['run_start', 'plan_ready', 'attempt_start']);

/**
 * True once the attempt the question reached has ended, so an unanswered question stops
 * blocking the next one. A question asked during an attempt expires at the first
 * `complete_rejected`, `done` or `attempt_start` after it. One asked between attempts (the last
 * boundary before it closed an attempt: `GoalRunner.steer` queues it for the next attempt) is
 * delivered by the next `attempt_start` and expires at the boundary after that. Limitation: the
 * runner records no event when an attempt goes to judging, so a question asked while judging is
 * counted against the attempt that just ran.
 */
export function questionExpired(events: readonly GoalEvent[], at: number): boolean {
  let queued = false;
  for (let i = at - 1; i >= 0; i--) {
    const t = events[i]?.eventType ?? '';
    if (ATTEMPT_END.has(t)) {
      queued = true;
      break;
    }
    if (ATTEMPT_OPEN.has(t)) break;
  }
  for (const e of events.slice(at + 1)) {
    if (queued && e.eventType === 'attempt_start') {
      queued = false;
      continue;
    }
    if (ATTEMPT_END.has(e.eventType) || e.eventType === 'attempt_start') return true;
  }
  return false;
}

/**
 * The id of the goal's unanswered question, derived from its own events; `null` if none. A
 * question expires at the end of the attempt it reached (`questionExpired`), so a goal that
 * never answers cannot hold `question-pending` forever. Pinned by `__tests__/ask.test.ts`
 * ("expires at attempt end").
 */
export function pendingQuestion(events: readonly GoalEvent[]): string | null {
  for (const [i, e] of events.entries()) {
    if (e.eventType !== 'steer') continue;
    const qid = QUESTION_RE.exec(String(e.payload.message ?? ''))?.[1];
    if (qid && findAnswer(events, qid) === null && !questionExpired(events, i)) return qid;
  }
  return null;
}

/** The goal's latest question, as `goals.get` reports it (`askState`). */
export interface AskState {
  qid: string;
  question: string;
  /** The goal's reply (`findAnswer`), or null while none has arrived. */
  answer: string | null;
  /** Unanswered and unexpired: it blocks a new question (`pendingQuestion`). */
  pending: boolean;
  /** True when a new question would be sent now: the goal is live and nothing is pending. */
  canAsk: boolean;
}

/**
 * The goal's latest question, its answer and whether a new one may be asked (the web goal page
 * renders this; the server is the one place the rule lives). `null` when no question was asked.
 */
export function askState(status: string, events: readonly GoalEvent[]): AskState | null {
  let last: { qid: string; question: string } | null = null;
  for (const e of events) {
    if (e.eventType !== 'steer') continue;
    const message = String(e.payload.message ?? '');
    const qid = QUESTION_RE.exec(message)?.[1];
    if (!qid) continue;
    const body = message.slice(`[QUESTION ${qid}] `.length);
    const hint = body.lastIndexOf(ANSWER_HINT);
    last = { qid, question: hint < 0 ? body : body.slice(0, hint) };
  }
  if (!last) return null;
  // A later ask is refused while one is pending, so a pending question is always the latest.
  const pending = pendingQuestion(events) !== null;
  return {
    qid: last.qid,
    question: last.question,
    answer: findAnswer(events, last.qid),
    pending,
    canAsk: ASKABLE.has(status) && !pending,
  };
}

/** `askState` for a goal in `store`; null when the goal does not exist or asked nothing. */
export function goalAskState(
  store: Pick<GoalStore, 'get' | 'getEvents'>,
  goalId: string,
): AskState | null {
  const goal = store.get(goalId);
  return goal ? askState(goal.status, store.getEvents(goalId)) : null;
}

/**
 * Ask a running goal a question through `steer` (`GoalRunner.steer`, the same
 * call `/goal steer` and `goals.steer` make). It writes nothing itself, so the
 * goal store keeps one writer. A goal holds at most one unanswered question:
 * a second ask returns `question-pending` and does not steer.
 */
export function askGoal(
  steer: (goalId: string, message: string) => boolean,
  store: Pick<GoalStore, 'get' | 'getEvents'>,
  goalId: string,
  text: string,
  opts: AskOptions = {},
): AskResult {
  const status = store.get(goalId)?.status;
  if (!status || !ASKABLE.has(status)) return { ok: false, reason: 'goal-not-running' };
  const pending = pendingQuestion(store.getEvents(goalId));
  if (pending) return { ok: false, reason: 'question-pending', qid: pending };
  const qid = (opts.newQid ?? defaultQid)();
  if (!steer(goalId, formatQuestion(qid, text))) return { ok: false, reason: 'goal-not-running' };
  return { ok: true, qid };
}
