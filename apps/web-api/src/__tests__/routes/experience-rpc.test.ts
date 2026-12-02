import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore, SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  FEEDBACK_NOTE_MAX as CONTRACT_NOTE_MAX,
  type FeedbackRatingSchema,
} from '@ethosagent/web-contracts';
import {
  FEEDBACK_NOTE_MAX,
  type FeedbackInput,
  openExperienceStore,
  type SQLiteExperienceStore,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { createWebApi, WebTokenRepository } from '../../index';
import { ExperienceService } from '../../services/experience.service';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

// A5 — `experience.feedback` over the real app: cookie auth, CSRF, the real session store and a
// real `learning/experience.db`. Wire codes (documented request/response examples):
//
//   POST /rpc/experience/feedback {"json":{"sessionId":"<id>","messageId":"<assistant id>",
//     "rating":"down","note":"wrong package manager"}}        -> 200 {"json":{"id":"<uuid>"}}
//   {"sessionId":"nope", ...}                                   -> 404 NOT_FOUND
//   {"messageId":"<a user row>", ...}                           -> 400 BAD_REQUEST
//   {"rating":"meh", ...}                                       -> 400 (schema validation)
//   Authorization: Bearer <api key>                             -> 403 (not in SCOPE_MAP; cookie only)
//   no cookie                                                   -> 401

const ORIGIN = 'http://localhost:3000';

const ReplySchema = z.object({
  json: z
    .object({
      id: z.string().optional(),
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  estimatedCostUsd: 0,
  apiCallCount: 0,
  compactionCount: 0,
};

describe('experience.feedback RPC', () => {
  let dataDir: string;
  let sessions: SQLiteSessionStore;
  let keys: SqliteApiKeyStore;
  let experience: SQLiteExperienceStore;
  let app: ReturnType<typeof createWebApi>['app'];
  let cookie: string;
  let sessionId: string;
  let userMessageId: string;
  let assistantMessageId: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-experience-rpc-'));
    sessions = new SQLiteSessionStore(':memory:');
    keys = new SqliteApiKeyStore(':memory:');
    app = createWebApi({
      dataDir,
      sessionStore: sessions,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: makeStubPersonalityRegistry([{ id: 'engineer', name: 'Engineer' }]),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      apiKeys: keys,
    }).app;
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, {
      headers: { origin: ORIGIN, host: 'localhost:3000' },
    });
    cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';

    sessionId = (await makeSession('web:exp')).id;
    const user = await sessions.appendMessage({ sessionId, role: 'user', content: 'use npm' });
    const assistant = await sessions.appendMessage({
      sessionId,
      role: 'assistant',
      content: 'ran pnpm',
    });
    userMessageId = user.id;
    assistantMessageId = assistant.id;
    experience = await openExperienceStore(dataDir, new FsStorage());
  });

  afterEach(async () => {
    experience.close();
    sessions.close();
    keys.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  function makeSession(
    key: string,
    extra: { personalityId?: string; metadata?: Record<string, unknown> } = {
      personalityId: 'engineer',
    },
  ) {
    return sessions.createSession({
      key,
      platform: 'web',
      provider: 'anthropic',
      model: 'claude-test',
      usage: ZERO_USAGE,
      ...extra,
    });
  }

  async function feedback(input: unknown, headers: Record<string, string> = {}) {
    const res = await app.request('/rpc/experience/feedback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: ORIGIN,
        host: 'localhost:3000',
        ...headers,
      },
      body: JSON.stringify({ json: input }),
    });
    const parsed = ReplySchema.safeParse(await res.json().catch(() => ({})));
    return { status: res.status, body: parsed.success ? (parsed.data.json ?? {}) : {} };
  }

  it('feedback: 200 records and returns id', async () => {
    const res = await feedback({
      sessionId,
      messageId: assistantMessageId,
      rating: 'down',
      note: 'wrong package manager',
    });
    expect(res.status).toBe(200);
    expect(res.body.id).toEqual(expect.any(String));
    expect(experience.latestFeedback(sessionId)).toMatchObject([
      {
        messageId: assistantMessageId,
        rating: 'down',
        note: 'wrong package manager',
        surface: 'web',
      },
    ]);
  });

  it('feedback: cleared drops the message from the latest view', async () => {
    await feedback({ sessionId, messageId: assistantMessageId, rating: 'up' });
    const res = await feedback({ sessionId, messageId: assistantMessageId, rating: 'cleared' });
    expect(res.status).toBe(200);
    expect(experience.latestFeedback(sessionId)).toEqual([]);
  });

  it('feedback: 404 unknown session', async () => {
    const res = await feedback({
      sessionId: 'no-such-session',
      messageId: assistantMessageId,
      rating: 'up',
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('feedback: 400 non-assistant message', async () => {
    const res = await feedback({ sessionId, messageId: userMessageId, rating: 'up' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BAD_REQUEST');
    const unknown = await feedback({ sessionId, messageId: 'no-such-message', rating: 'up' });
    expect(unknown.status).toBe(400);
    expect(experience.latestFeedback(sessionId)).toEqual([]);
  });

  it('feedback: 400 validation error on a bad rating or an over-long note', async () => {
    const badRating = await feedback({ sessionId, messageId: assistantMessageId, rating: 'meh' });
    expect(badRating.status).toBe(400);
    const longNote = await feedback({
      sessionId,
      messageId: assistantMessageId,
      rating: 'down',
      note: 'x'.repeat(501),
    });
    expect(longNote.status).toBe(400);
  });

  it('feedback: personalityId comes from the session row', async () => {
    await feedback({
      sessionId,
      messageId: assistantMessageId,
      rating: 'down',
      // A client-supplied personalityId is not part of the contract and never reaches the row.
      personalityId: 'someone-else',
    });
    const rows = experience.latestFeedback(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.personalityId).toBe('engineer');
  });

  it('feedback: 401 without a cookie, 403 for a bearer key (cookie only)', async () => {
    const anon = await feedback(
      { sessionId, messageId: assistantMessageId, rating: 'up' },
      { cookie: '' },
    );
    expect(anon.status).toBe(401);
    const { secret } = await keys.create({ name: 'wide', scopes: ['sessions:read', 'chat:send'] });
    const bearer = await feedback(
      { sessionId, messageId: assistantMessageId, rating: 'up' },
      { cookie: '', authorization: `Bearer ${secret}` },
    );
    expect(bearer.status).toBe(403);
  });

  it('feedback: 400 session without a personality (session_unbound)', async () => {
    const bare = await makeSession('web:bare', {});
    const a = await sessions.appendMessage({ sessionId: bare.id, role: 'assistant', content: 'x' });
    const res = await feedback({ sessionId: bare.id, messageId: a.id, rating: 'up' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BAD_REQUEST');
  });

  it('feedback: 404 incognito session, nothing recorded', async () => {
    const inc = await makeSession('web:inc', {
      personalityId: 'engineer',
      metadata: { incognito: true },
    });
    const a = await sessions.appendMessage({ sessionId: inc.id, role: 'assistant', content: 'x' });
    const res = await feedback({
      sessionId: inc.id,
      messageId: a.id,
      rating: 'down',
      note: 'private',
    });
    expect(res.status).toBe(404);
    expect(experience.latestFeedback(inc.id)).toEqual([]);
    // Indistinguishable from an unknown session: same status, code and message shape.
    const ghost = await feedback({ sessionId: 'ghost', messageId: a.id, rating: 'down' });
    expect(res.body.code).toBe(ghost.body.code);
    expect(res.body.message).toBe(ghost.body.message?.replace('ghost', inc.id));
  });

  it('the wiring rating and note limit match the web contract', () => {
    expectTypeOf<FeedbackInput['rating']>().toEqualTypeOf<z.infer<typeof FeedbackRatingSchema>>();
    expect(FEEDBACK_NOTE_MAX).toBe(CONTRACT_NOTE_MAX);
  });

  it('ExperienceService does not cache a failed open and close() does not rethrow it', async () => {
    let calls = 0;
    const svc = new ExperienceService({
      sessions,
      openStore: async () => {
        calls += 1;
        if (calls === 1) throw new Error('disk full');
        return experience;
      },
    });
    const input = { sessionId, messageId: assistantMessageId, rating: 'up' as const };
    await expect(svc.feedback(input)).rejects.toThrow('disk full');
    const retry = await svc.feedback(input);
    expect(retry.ok).toBe(true);
    expect(calls).toBe(2);
    const failing = new ExperienceService({
      sessions,
      openStore: async () => {
        throw new Error('nope');
      },
    });
    await expect(failing.feedback(input)).rejects.toThrow('nope');
    await expect(failing.close()).resolves.toBeUndefined();
  });
});
