import type { SessionStore } from '@ethosagent/types';
import type { ExperienceFeedbackInput } from '@ethosagent/web-contracts';
import {
  type RecordFeedbackResult,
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

export class ExperienceService {
  private store: Promise<SQLiteExperienceStore> | undefined;

  constructor(private readonly deps: ExperienceServiceDeps) {}

  /** Opens once and caches the handle; a rejected open is dropped so the next call retries. */
  private openOnce(): Promise<SQLiteExperienceStore> {
    if (this.store) return this.store;
    const opening = this.deps.openStore();
    this.store = opening;
    opening.catch(() => {
      if (this.store === opening) this.store = undefined;
    });
    return opening;
  }

  /** Surface is always `'web'` here; the CLI records its own. */
  async feedback(input: ExperienceFeedbackInput): Promise<RecordFeedbackResult> {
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
    (await open?.catch(() => undefined))?.close();
  }
}
