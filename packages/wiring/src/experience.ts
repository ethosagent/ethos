// Experience flywheel composition (plan experience-flywheel, A5). Apps reach
// `@ethosagent/experience` only through here (archcheck `l5-apps-through-wiring`): the store
// opener and the one explicit-feedback entry point the CLI `/feedback` command and the web
// `experience.feedback` RPC share, so the session and message checks and the server-side
// `personalityId` resolution have one owner.

import { join } from 'node:path';
import { isIncognitoSession } from '@ethosagent/core';
import {
  experienceDbPath as dbPathOf,
  type FeedbackInput,
  SQLiteExperienceStore,
} from '@ethosagent/experience';
import type { Session, SessionStore, Storage, StoredMessage } from '@ethosagent/types';

export { type FeedbackInput, SQLiteExperienceStore };

/** `<dataDir>/learning/experience.db`. */
export const experienceDbPath = dbPathOf;

/**
 * Open `learning/experience.db`. The `learning/` directory is created through `Storage` first
 * (`SQLiteExperienceStore` only opens the file), which is why this is async. The caller owns the
 * handle and closes it.
 */
export async function openExperienceStore(
  dataDir: string,
  storage: Storage,
): Promise<SQLiteExperienceStore> {
  await storage.mkdir(join(dataDir, 'learning'));
  return new SQLiteExperienceStore(dbPathOf(dataDir));
}

/** Longest feedback note. Mirrored by web-contracts' `FEEDBACK_NOTE_MAX` (pinned equal by apps/web-api/src/__tests__/routes/experience-rpc.test.ts). */
export const FEEDBACK_NOTE_MAX = 500;

export type RecordFeedbackRefusal =
  | 'session_not_found'
  | 'session_unbound'
  | 'incognito_session'
  | 'note_too_long'
  | 'not_assistant_message';

export type RecordFeedbackResult =
  | { ok: true; id: string }
  | { ok: false; code: RecordFeedbackRefusal; reason: string };

export interface RecordFeedbackRequest {
  store: Pick<SQLiteExperienceStore, 'recordFeedback'>;
  sessions: Pick<SessionStore, 'getSession' | 'getMessages'>;
  sessionId: string;
  messageId: string;
  rating: FeedbackInput['rating'];
  note?: string;
  surface: FeedbackInput['surface'];
  /**
   * Trusted in-process callers only (the CLI); never fill from request input. A caller that
   * already loaded the session and picked the message skips the re-read. The pair is still
   * checked to belong together and to match `sessionId`.
   */
  resolved?: { session: Session; message: StoredMessage };
}

const refuse = (code: RecordFeedbackRefusal, reason: string): RecordFeedbackResult => ({
  ok: false,
  code,
  reason,
});

/**
 * Record one explicit rating on an assistant message. `personalityId` is read from the session
 * row, never from the caller. An incognito session (`metadata.incognito`, `isIncognitoSession`
 * in core) is refused here for every surface, so no row outlives the scrub. A shared-room session
 * is accepted: shared sessions are filtered at labelling time (plan task C5), not at capture.
 * Known cost: without `resolved`, validation reads the session's whole transcript, because a
 * newest-N read would wrongly refuse an older message.
 */
export async function recordSessionFeedback(
  req: RecordFeedbackRequest,
): Promise<RecordFeedbackResult> {
  const { resolved } = req;
  if (
    resolved &&
    (resolved.message.sessionId !== resolved.session.id || resolved.session.id !== req.sessionId)
  ) {
    return refuse('session_not_found', `No session ${req.sessionId}`);
  }
  const session = resolved?.session ?? (await req.sessions.getSession(req.sessionId));
  if (!session) return refuse('session_not_found', `No session ${req.sessionId}`);
  if (isIncognitoSession(session)) {
    return refuse('incognito_session', 'Feedback is not recorded in an incognito session');
  }
  if (!session.personalityId) {
    return refuse(
      'session_unbound',
      'This session has no personality, so feedback has nothing to attach to',
    );
  }
  if (req.note && req.note.length > FEEDBACK_NOTE_MAX) {
    return refuse(
      'note_too_long',
      `Note is ${req.note.length} characters; the limit is ${FEEDBACK_NOTE_MAX}`,
    );
  }
  const target =
    req.resolved?.message ??
    (await req.sessions.getMessages(session.id)).find((m) => m.id === req.messageId);
  if (target?.role !== 'assistant') {
    return refuse(
      'not_assistant_message',
      'Feedback applies to an assistant message of this session',
    );
  }
  const { id } = req.store.recordFeedback({
    sessionId: session.id,
    messageId: target.id,
    personalityId: session.personalityId,
    rating: req.rating,
    ...(req.note ? { note: req.note } : {}),
    surface: req.surface,
  });
  return { ok: true, id };
}

/** How many newest rows to scan: enough to pass a turn's trailing tool results. */
const LAST_ASSISTANT_TAIL = 200;

/** The newest assistant row of a session, or null. */
export async function findLastAssistantMessage(
  sessions: Pick<SessionStore, 'getMessages'>,
  sessionId: string,
): Promise<StoredMessage | null> {
  const tail = await sessions.getMessages(sessionId, { limit: LAST_ASSISTANT_TAIL });
  return [...tail].reverse().find((m) => m.role === 'assistant') ?? null;
}
