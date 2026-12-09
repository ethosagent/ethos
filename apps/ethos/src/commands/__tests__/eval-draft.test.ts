import { access, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session, StoredMessage } from '@ethosagent/types';
import { MISSION_SESSION_REFUSAL } from '@ethosagent/wiring';
import { afterEach, describe, expect, it } from 'vitest';
import { parseLocalArgs } from '../eval';
import {
  buildDraftPromptFromMessages,
  type DraftEvalSessionReader,
  draftEvalFromSession,
  parseDraftArgs,
  redactDraftPrompt,
  sessionIdToDraftSlug,
} from '../eval-draft';

type MemorySessionStore = DraftEvalSessionReader & {
  sessions: Map<string, Session>;
  messages: Map<string, StoredMessage[]>;
};

function memorySessionStore(): MemorySessionStore {
  const sessions = new Map<string, Session>();
  const messages = new Map<string, StoredMessage[]>();
  return {
    sessions,
    messages,
    async getSession(id: string) {
      return sessions.get(id) ?? null;
    },
    async getMessages(sessionId: string) {
      return messages.get(sessionId) ?? [];
    },
  };
}

const FAKE_OPENAI_KEY = 'sk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH';

let tmpDirs: string[] = [];

afterEach(async () => {
  tmpDirs = [];
});

async function tempOutDir(): Promise<string> {
  const dir = join(
    await import('node:os').then((m) => m.tmpdir()),
    `ethos-eval-draft-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(dir, { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

function baseSession(id: string, patch?: Partial<Session>): Session {
  const now = new Date('2025-01-01T00:00:00Z');
  return {
    id,
    key: `cli:${id}`,
    platform: 'cli',
    model: 'test',
    provider: 'anthropic',
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      estimatedCostUsd: 0,
      apiCallCount: 0,
      compactionCount: 0,
    },
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}

describe('draftEvalFromSession', () => {
  it('refuses shared-room sessions without creating a directory', async () => {
    const store = memorySessionStore();
    const id = 'Sess_ABC';
    store.sessions.set(id, baseSession(id, { metadata: { roomAudience: 'shared' } }));
    const outDir = await tempOutDir();

    await expect(
      draftEvalFromSession(store, { personality: 'muse', sessionId: id, outDir }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      cause: 'session is a shared room; drafts are private sessions only',
    });

    await expect(access(join(outDir, sessionIdToDraftSlug(id)))).rejects.toThrow();
  });

  it('refuses a mission report session with its own wording', async () => {
    const store = memorySessionStore();
    const id = 'mission-turn';
    store.sessions.set(id, baseSession(id, { key: 'mission:m1:report:r1:a1' }));
    const outDir = await tempOutDir();
    await expect(
      draftEvalFromSession(store, { personality: 'muse', sessionId: id, outDir }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', cause: MISSION_SESSION_REFUSAL });
  });

  it('refuses an incognito session', async () => {
    const store = memorySessionStore();
    const id = 'incog';
    store.sessions.set(id, baseSession(id, { metadata: { incognito: true } }));
    const outDir = await tempOutDir();
    await expect(
      draftEvalFromSession(store, { personality: 'muse', sessionId: id, outDir }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(access(join(outDir, sessionIdToDraftSlug(id)))).rejects.toThrow();
  });

  it('refuses an unstamped group session by key shape', async () => {
    const store = memorySessionStore();
    const id = 'group';
    store.sessions.set(
      id,
      baseSession(id, { key: 'telegram:botkey:-100123', platform: 'telegram' }),
    );
    const outDir = await tempOutDir();
    await expect(
      draftEvalFromSession(store, { personality: 'muse', sessionId: id, outDir }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(access(join(outDir, sessionIdToDraftSlug(id)))).rejects.toThrow();
  });

  it('redacts email and fake OpenAI keys from the written yaml', async () => {
    const store = memorySessionStore();
    const id = 'email-key-session';
    store.sessions.set(id, baseSession(id, { personalityId: 'muse' }));
    const t0 = new Date('2025-01-02T10:00:00Z');
    store.messages.set(id, [
      {
        id: 'm1',
        sessionId: id,
        role: 'user',
        content: `Reach ada@example.com and use ${FAKE_OPENAI_KEY}`,
        timestamp: t0,
      },
      {
        id: 'm2',
        sessionId: id,
        role: 'assistant',
        content: 'ok',
        timestamp: new Date(t0.getTime() + 1),
      },
    ]);
    const outDir = await tempOutDir();
    await draftEvalFromSession(store, { personality: 'muse', sessionId: id, outDir });
    const yaml = await readFile(join(outDir, sessionIdToDraftSlug(id), 'task.yaml'), 'utf-8');
    expect(yaml).not.toContain('ada@example.com');
    expect(yaml).not.toContain(FAKE_OPENAI_KEY);
    expect(yaml).toContain('[REDACTED:email]');
    expect(yaml).toContain('[REDACTED:openai-key]');
  });

  it('refuses personality mismatch without writing', async () => {
    const store = memorySessionStore();
    const id = 'bound-wrong';
    store.sessions.set(id, baseSession(id, { personalityId: 'coach' }));
    store.messages.set(id, [
      {
        id: 'm1',
        sessionId: id,
        role: 'user',
        content: 'hi',
        timestamp: new Date(),
      },
    ]);
    const outDir = await tempOutDir();
    await expect(
      draftEvalFromSession(store, { personality: 'muse', sessionId: id, outDir }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(access(join(outDir, sessionIdToDraftSlug(id)))).rejects.toThrow();
  });

  it('does not overwrite an existing draft directory', async () => {
    const store = memorySessionStore();
    const id = 'dup-draft';
    store.sessions.set(id, baseSession(id));
    store.messages.set(id, [
      { id: 'm1', sessionId: id, role: 'user', content: 'hi', timestamp: new Date() },
    ]);
    const outDir = await tempOutDir();
    const slug = sessionIdToDraftSlug(id);
    await mkdir(join(outDir, slug), { recursive: true });
    await expect(
      draftEvalFromSession(store, { personality: 'muse', sessionId: id, outDir }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('throws FILE_NOT_FOUND when session is missing', async () => {
    const store = memorySessionStore();
    const outDir = await tempOutDir();
    await expect(
      draftEvalFromSession(store, {
        personality: 'muse',
        sessionId: 'missing-1',
        outDir,
      }),
    ).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND',
      cause: expect.stringContaining('missing-1'),
    });
  });
});

describe('redactDraftPrompt', () => {
  it('applies secret redaction before PII', () => {
    const out = redactDraftPrompt(`mail me at ada@example.com key ${FAKE_OPENAI_KEY}`);
    expect(out).toContain('[REDACTED:email]');
    expect(out).toContain('[REDACTED:openai-key]');
  });
});

describe('buildDraftPromptFromMessages', () => {
  it('includes only user and assistant text in chronological order', () => {
    const id = 's1';
    const messages: StoredMessage[] = [
      { id: 'b', sessionId: id, role: 'assistant', content: 'B', timestamp: new Date(2) },
      { id: 'a', sessionId: id, role: 'user', content: 'A', timestamp: new Date(1) },
      { id: 't', sessionId: id, role: 'tool_result', content: 'secret', timestamp: new Date(3) },
    ];
    expect(buildDraftPromptFromMessages(messages)).toBe('A\n\nB');
  });
});

describe('parseDraftArgs', () => {
  it('parses personality and --from-session', () => {
    expect(parseDraftArgs(['muse', '--from-session', 'abc-123'])).toEqual({
      personality: 'muse',
      sessionId: 'abc-123',
    });
  });
});

describe('eval local arg parsing unchanged', () => {
  it('parseLocalArgs keeps prior flags', () => {
    expect(parseLocalArgs(['--dataset', 'evals/local', '--concurrency', '2'])).toEqual({
      model: undefined,
      dataset: 'evals/local',
      concurrency: 2,
    });
  });
});
