import { ethosDir } from '@ethosagent/config';
import type { SessionStore, Storage } from '@ethosagent/types';
import { createSessionStore, openExperienceStore, recordSessionFeedback } from '@ethosagent/wiring';

// Slash commands that act on the live session's stored history: `/undo` and `/feedback`.
// Split out of chat.ts, which has no size headroom (`.size-baseline.json`).

export interface SlashPalette {
  out: (s: string) => void;
  c: { reset: string; dim: string; green: string; red: string; yellow: string };
}

/** `/undo [N]`: drop the last N turns of the live session. */
export async function runUndoSlash(
  arg: string,
  sessionKey: string,
  { out, c }: SlashPalette,
): Promise<void> {
  const count = Math.max(1, Number.parseInt(arg || '1', 10) || 1);
  const store = createSessionStore({ dataDir: ethosDir() });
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

export const FEEDBACK_USAGE = 'Usage: /feedback up|down|clear [note]';
/** Mirrors `FEEDBACK_NOTE_MAX` in `@ethosagent/web-contracts` (the web RPC's limit). */
const NOTE_MAX = 500;
/** The newest rows are enough to find the last assistant reply, tool results included. */
const TAIL = 200;
const RATINGS = { up: 'up', down: 'down', clear: 'cleared' } as const;

export interface FeedbackSlashDeps extends SlashPalette {
  sessionKey: string;
  dataDir: string;
  storage: Storage;
  sessions: SessionStore;
}

/** `/feedback up|down|clear [note]`: rate the last assistant reply of the live session. */
export async function runFeedbackSlash(arg: string, deps: FeedbackSlashDeps): Promise<void> {
  const { out, c } = deps;
  const [word = '', ...rest] = arg.trim().split(/\s+/);
  const rating = word in RATINGS ? RATINGS[word as keyof typeof RATINGS] : undefined;
  if (!rating) {
    out(`${c.dim}${FEEDBACK_USAGE}${c.reset}\n`);
    return;
  }
  const note = rest.join(' ');
  if (note.length > NOTE_MAX) {
    out(`${c.red}[note too long: ${note.length} characters, the limit is ${NOTE_MAX}]${c.reset}\n`);
    return;
  }
  const session = await deps.sessions.getSessionByKey(deps.sessionKey);
  if (!session) {
    out(`${c.dim}[no session yet — send a message first]${c.reset}\n`);
    return;
  }
  const tail = await deps.sessions.getMessages(session.id, { limit: TAIL });
  const last = [...tail].reverse().find((m) => m.role === 'assistant');
  if (!last) {
    out(`${c.dim}[no assistant reply to rate yet]${c.reset}\n`);
    return;
  }
  const store = await openExperienceStore(deps.dataDir, deps.storage);
  try {
    const result = await recordSessionFeedback({
      store,
      sessions: deps.sessions,
      sessionId: session.id,
      messageId: last.id,
      rating,
      ...(note ? { note } : {}),
      surface: 'cli',
    });
    out(
      result.ok
        ? `${c.green}[feedback ${rating === 'cleared' ? 'cleared' : `recorded: ${rating}`}]${c.reset}\n`
        : `${c.red}[${result.reason}]${c.reset}\n`,
    );
  } finally {
    store.close();
  }
}

/** The chat REPL's `/feedback`: opens the real session store, refuses in an incognito session. */
export async function runFeedbackSlashCommand(
  arg: string,
  state: { sessionKey: string; incognito: boolean },
  storage: Storage,
  palette: SlashPalette,
): Promise<void> {
  if (state.incognito) {
    palette.out(
      `${palette.c.dim}[feedback is not recorded in an incognito session]${palette.c.reset}\n`,
    );
    return;
  }
  const sessions = createSessionStore({ dataDir: ethosDir() });
  try {
    await runFeedbackSlash(arg, {
      ...palette,
      sessionKey: state.sessionKey,
      dataDir: ethosDir(),
      storage,
      sessions,
    });
  } finally {
    sessions.close();
  }
}
