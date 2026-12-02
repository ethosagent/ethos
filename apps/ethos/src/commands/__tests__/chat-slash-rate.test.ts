import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import { openExperienceStore, type SQLiteExperienceStore } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runFeedbackSlash } from '../../lib/chat-history-slash';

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
    const s = await sessions.createSession({
      key: 'cli:rate',
      platform: 'cli',
      provider: 'anthropic',
      model: 'claude-test',
      personalityId: 'engineer',
      usage: ZERO_USAGE,
    });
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
    const empty = await sessions.createSession({
      key: 'cli:empty',
      platform: 'cli',
      provider: 'anthropic',
      model: 'claude-test',
      personalityId: 'engineer',
      usage: ZERO_USAGE,
    });
    lines.length = 0;
    await run('up', 'cli:empty');
    expect(lines.join('')).toContain('no assistant reply');
    expect(experience.latestFeedback(empty.id)).toEqual([]);
  });
});
