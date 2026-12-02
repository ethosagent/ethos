import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Session, SessionStore } from '@ethosagent/types';
import {
  createSessionStore,
  openExperienceStore,
  type SQLiteExperienceStore,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runFeedbackSlash, runUndoSlash } from '../../lib/chat-history-slash';

// A5 — `/feedback up|down|clear [note]` rates the last assistant turn of the live session into a
// temp `learning/experience.db`. (Named chat-slash-rate: `chat-slash-feedback.test.ts` is the
// unrelated C6 slash-notice test.)

const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  estimatedCostUsd: 0,
  apiCallCount: 0,
  compactionCount: 0,
};
const c = { reset: '', dim: '', green: '', red: '', yellow: '' };

const makeSession = (
  store: Pick<SessionStore, 'createSession'>,
  key: string,
  extra: Partial<Omit<Session, 'id' | 'createdAt' | 'updatedAt'>> = { personalityId: 'engineer' },
) =>
  store.createSession({
    key,
    platform: 'cli',
    provider: 'anthropic',
    model: 'claude-test',
    usage: ZERO_USAGE,
    ...extra,
  });

describe('/feedback slash command', () => {
  let dataDir: string;
  let sessions: SQLiteSessionStore;
  let experience: SQLiteExperienceStore;
  let sessionId: string;
  let lastAssistantId: string;
  let lines: string[];

  const run = (arg: string, sessionKey = 'cli:rate') =>
    runFeedbackSlash(arg, {
      sessionKey,
      dataDir,
      storage: new FsStorage(),
      sessions,
      out: (s) => lines.push(s),
      c,
    });

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-chat-rate-'));
    sessions = new SQLiteSessionStore(':memory:');
    lines = [];
    const s = await makeSession(sessions, 'cli:rate');
    sessionId = s.id;
    await sessions.appendMessage({ sessionId, role: 'user', content: 'first' });
    await sessions.appendMessage({ sessionId, role: 'assistant', content: 'one' });
    await sessions.appendMessage({ sessionId, role: 'user', content: 'second' });
    const last = await sessions.appendMessage({ sessionId, role: 'assistant', content: 'two' });
    lastAssistantId = last.id;
    // A trailing tool_result row must not be mistaken for the turn being rated.
    await sessions.appendMessage({
      sessionId,
      role: 'tool_result',
      content: 'ok',
      toolCallId: 't1',
    });
    experience = await openExperienceStore(dataDir, new FsStorage());
  });

  afterEach(async () => {
    experience.close();
    sessions.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('/feedback down records on last assistant message', async () => {
    await run('down wrong package manager');
    expect(experience.latestFeedback(sessionId)).toMatchObject([
      {
        messageId: lastAssistantId,
        personalityId: 'engineer',
        rating: 'down',
        note: 'wrong package manager',
        surface: 'cli',
      },
    ]);
    expect(lines.join('')).toContain('recorded');
  });

  it('/feedback clear writes a cleared event that drops the rating', async () => {
    await run('up');
    await run('clear');
    expect(experience.latestFeedback(sessionId)).toEqual([]);
  });

  it('a bad rating prints usage and records nothing', async () => {
    await run('sideways');
    expect(lines.join('')).toContain('Usage: /feedback up|down|clear [note]');
    expect(experience.latestFeedback(sessionId)).toEqual([]);
  });

  it('an over-long note is refused and records nothing', async () => {
    await run(`down ${'x'.repeat(501)}`);
    expect(lines.join('')).toContain('500');
    expect(experience.latestFeedback(sessionId)).toEqual([]);
  });

  it('no session yet and no assistant turn yet are explained, not thrown', async () => {
    await run('up', 'cli:none');
    expect(lines.join('')).toContain('no session');
    const empty = await makeSession(sessions, 'cli:empty');
    lines.length = 0;
    await run('up', 'cli:empty');
    expect(lines.join('')).toContain('no assistant reply');
    expect(experience.latestFeedback(empty.id)).toEqual([]);
  });

  it('a prototype-key word prints usage, not a crash or a bogus rating', async () => {
    for (const word of ['toString', '__proto__', 'constructor']) {
      lines.length = 0;
      await run(word);
      expect(lines.join('')).toContain('Usage: /feedback up|down|clear [note]');
    }
    expect(experience.latestFeedback(sessionId)).toEqual([]);
  });

  it('an incognito session is refused through the command entry point', async () => {
    const inc = await makeSession(sessions, 'cli:inc', {
      personalityId: 'engineer',
      metadata: { incognito: true },
    });
    await sessions.appendMessage({ sessionId: inc.id, role: 'assistant', content: 'secret' });
    await run('down leaked', 'cli:inc');
    expect(lines.join('')).toContain('incognito');
    expect(experience.latestFeedback(inc.id)).toEqual([]);
  });
});

describe('/undo (moved to chat-history-slash)', () => {
  it('drops the last turn through the shared session store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ethos-undo-'));
    const store = createSessionStore({ dataDir: dir });
    try {
      const s = await makeSession(store, 'cli:undo', {});
      await store.appendMessage({ sessionId: s.id, role: 'user', content: 'a' });
      await store.appendMessage({ sessionId: s.id, role: 'assistant', content: 'A' });
      const out: string[] = [];
      await runUndoSlash('', { sessionKey: 'cli:undo', dataDir: dir, out: (x) => out.push(x), c });
      expect(out.join('')).toContain('undid 1 turn');
      expect(await store.getMessages(s.id)).toEqual([]);
      out.length = 0;
      await runUndoSlash('', { sessionKey: 'cli:none', dataDir: dir, out: (x) => out.push(x), c });
      expect(out.join('')).toContain('no session found');
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
