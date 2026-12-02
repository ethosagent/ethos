// Experience flywheel composition (plan experience-flywheel, A5). Apps reach
// `@ethosagent/experience` only through here (archcheck `l5-apps-through-wiring`): the store
// opener and the one explicit-feedback entry point the CLI `/feedback` command and the web
// `experience.feedback` RPC share, so the session and message checks and the server-side
// `personalityId` resolution have one owner.

import { join } from 'node:path';
import {
  experienceDbPath as dbPathOf,
  type FeedbackInput,
  SQLiteExperienceStore,
} from '@ethosagent/experience';
import type { SessionStore, Storage } from '@ethosagent/types';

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

export type RecordFeedbackRefusal =
  | 'session_not_found'
  | 'session_unbound'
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
}

/**
 * Record one explicit rating on an assistant message. `personalityId` is read from the session
 * row, never from the caller. A session in a shared room is accepted: shared sessions are
 * filtered at labelling time (plan task C5), not at capture.
 */
export async function recordSessionFeedback(
  req: RecordFeedbackRequest,
): Promise<RecordFeedbackResult> {
  const session = await req.sessions.getSession(req.sessionId);
  if (!session) {
    return { ok: false, code: 'session_not_found', reason: `No session ${req.sessionId}` };
  }
  if (!session.personalityId) {
    return {
      ok: false,
      code: 'session_unbound',
      reason: 'This session has no personality, so feedback has nothing to attach to',
    };
  }
  const messages = await req.sessions.getMessages(session.id);
  const target = messages.find((m) => m.id === req.messageId);
  if (target?.role !== 'assistant') {
    return {
      ok: false,
      code: 'not_assistant_message',
      reason: 'Feedback applies to an assistant message of this session',
    };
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
