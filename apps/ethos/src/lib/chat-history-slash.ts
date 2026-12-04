import { ethosDir } from '@ethosagent/config';
import { getSlashCommand } from '@ethosagent/surface-kit';
import type { SessionStore, Storage } from '@ethosagent/types';
import {
  createSessionStore,
  findLastAssistantMessage,
  openExperienceStore,
  recordSessionFeedback,
} from '@ethosagent/wiring';

// Slash commands that act on the live session's stored history: `/undo` and `/feedback`.
// Split out of chat.ts, which has no size headroom (`.size-baseline.json`).

export interface SlashPalette {
  out: (s: string) => void;
  c: { reset: string; dim: string; green: string; red: string; yellow: string };
}

/** `/undo [N]`: drop the last N turns of the live session. */
export async function runUndoSlash(
  arg: string,
  { sessionKey, dataDir, out, c }: SlashPalette & { sessionKey: string; dataDir: string },
): Promise<void> {
  const count = Math.max(1, Number.parseInt(arg || '1', 10) || 1);
  const store = createSessionStore({ dataDir });
  try {
    const session = await store.getSessionByKey(sessionKey);
    if (!session) {
      out(`${c.dim}[no session found — send a message first]${c.reset}\n`);
      return;
    }
    const removed = await store.undoTurns(session.id, count);
    if (!removed) {
      out(`${c.dim}[nothing to undo]${c.reset}\n`);
    } else {
      out(`${c.dim}[undid ${removed} turn${removed > 1 ? 's' : ''}]${c.reset}\n`);
    }
  } finally {
    store.close();
  }
}

export interface FeedbackSlashOptions extends SlashPalette {
  /** Defaults to `ethosDir()`; tests point it at a temp dir. */
  dataDir?: string;
  /** Test seam; absent, the real session store under `dataDir` is opened and closed here. */
  sessions?: SessionStore;
}

function feedbackRating(word: string): 'up' | 'down' | 'cleared' | undefined {
  if (word === 'up' || word === 'down') return word;
  return word === 'clear' ? 'cleared' : undefined;
}

/**
 * `/feedback up|down|clear [note]`: rate the last assistant reply of the live session. Incognito
 * and note-length refusals come from wiring's `recordSessionFeedback` (one owner for every
 * surface); this only renders them.
 */
export async function runFeedbackSlash(
  arg: string,
  sessionKey: string,
  storage: Storage,
  deps: FeedbackSlashOptions,
): Promise<void> {
  const { out, c } = deps;
  const dataDir = deps.dataDir ?? ethosDir();
  const [word = '', ...rest] = arg.trim().split(/\s+/);
  const rating = feedbackRating(word);
  if (!rating) {
    out(
      `${c.dim}Usage: ${getSlashCommand('feedback')?.usage ?? '/feedback up|down|clear [note]'}${c.reset}\n`,
    );
    return;
  }
  const note = rest.join(' ');
  const owned = deps.sessions ? undefined : createSessionStore({ dataDir });
  const sessions = deps.sessions ?? owned;
  const store = await openExperienceStore(dataDir, storage);
  try {
    const session = await sessions?.getSessionByKey(sessionKey);
    if (!sessions || !session) {
      out(`${c.dim}[no session yet — send a message first]${c.reset}\n`);
      return;
    }
    const message = await findLastAssistantMessage(sessions, session.id);
    if (!message) {
      out(`${c.dim}[no assistant reply to rate yet]${c.reset}\n`);
      return;
    }
    const result = await recordSessionFeedback({
      store,
      sessions,
      sessionId: session.id,
      messageId: message.id,
      rating,
      ...(note ? { note } : {}),
      surface: 'cli',
      resolved: { session, message },
    });
    out(
      result.ok
        ? `${c.green}[feedback ${rating === 'cleared' ? 'cleared' : `recorded: ${rating}`}]${c.reset}\n`
        : `${c.red}[${result.reason}]${c.reset}\n`,
    );
  } finally {
    store.close();
    owned?.close();
  }
}
