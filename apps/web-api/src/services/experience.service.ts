import type { SessionStore } from '@ethosagent/types';
import {
  type RecordFeedbackRefusal,
  recordSessionFeedback,
  type SQLiteExperienceStore,
} from '@ethosagent/wiring';

// The web door onto the experience flywheel (plan experience-flywheel A5; E2 adds metrics,
// playbook and unretire). Thin: the session and message checks and the server-side
// `personalityId` live in wiring's `recordSessionFeedback`, shared with the CLI `/feedback`.

export interface ExperienceServiceDeps {
  sessions: Pick<SessionStore, 'getSession' | 'getMessages'>;
  /** Opens (and caches) `learning/experience.db` on first use. */
  openStore: () => Promise<SQLiteExperienceStore>;
}

export type ExperienceFeedbackRequest = {
  sessionId: string;
  messageId: string;
  rating: 'up' | 'down' | 'cleared';
  note?: string | undefined;
};

export type ExperienceServiceResult =
  | { ok: true; id: string }
  | { ok: false; code: RecordFeedbackRefusal; reason: string };

export class ExperienceService {
  private store: Promise<SQLiteExperienceStore> | undefined;

  constructor(private readonly deps: ExperienceServiceDeps) {}

  private openOnce(): Promise<SQLiteExperienceStore> {
    this.store ??= this.deps.openStore();
    return this.store;
  }

  /** Surface is always `'web'` here; the CLI records its own. */
  async feedback(input: ExperienceFeedbackRequest): Promise<ExperienceServiceResult> {
    return recordSessionFeedback({
      store: await this.openOnce(),
      sessions: this.deps.sessions,
      sessionId: input.sessionId,
      messageId: input.messageId,
      rating: input.rating,
      ...(input.note ? { note: input.note } : {}),
      surface: 'web',
    });
  }

  /** Close the store if it was ever opened. Idempotent. */
  async close(): Promise<void> {
    const open = this.store;
    this.store = undefined;
    if (open) (await open).close();
  }
}
