import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStreamBuffer } from '@ethosagent/agent-bridge';
import { SQLiteSessionStore, SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import { isEthosError } from '@ethosagent/types';
import type { ActivityEvent, SseEvent } from '@ethosagent/web-contracts';
import { MISSION_SESSION_REFUSAL } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatRepository } from '../features/chat/repository';
import { ChatService } from '../features/chat/service';
import { createWebApi, WebTokenRepository } from '../index';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from './test-helpers';

// Mission report turns are runner-written, not conversations: hidden from every
// list/search a person browses, refused as a chat.send target, still readable by id.
// Enforcers: `isMissionSessionKey` (packages/core/src/chat-audience.ts),
// `SessionsRepository.list` (features/sessions/repository.ts), `ChatService.send`.

const ORIGIN = 'http://localhost:3000';
const USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  estimatedCostUsd: 0,
  apiCallCount: 0,
  compactionCount: 0,
};

describe('mission report sessions are hidden from the web API', () => {
  let dataDir: string;
  let store: SQLiteSessionStore;
  let keys: SqliteApiKeyStore;
  let app: ReturnType<typeof createWebApi>['app'];
  let cookie: string;
  let missionId: string;
  let webId: string;

  const mk = (key: string) =>
    store.createSession({
      key,
      platform: 'web',
      provider: 'anthropic',
      model: 'm',
      personalityId: 'engineer',
      usage: USAGE,
    });

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-hide-mission-'));
    store = new SQLiteSessionStore(':memory:');
    keys = new SqliteApiKeyStore(':memory:');
    app = createWebApi({
      dataDir,
      sessionStore: store,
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
    const mission = await mk('mission:m1:report:r1:a1');
    const web = await mk('web:plain');
    missionId = mission.id;
    webId = web.id;
    await store.appendMessage({ sessionId: missionId, role: 'user', content: 'pineapple report' });
    await store.appendMessage({ sessionId: webId, role: 'user', content: 'pineapple chat' });
  });

  afterEach(async () => {
    store.close();
    keys.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function rpc(path: string, input: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(`/rpc/${path}`, {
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
    return { status: res.status, body: (await res.json()) as { json?: Record<string, unknown> } };
  }

  const ids = (body: { json?: Record<string, unknown> }): string[] =>
    ((body.json?.items as { id: string }[] | undefined) ?? []).map((s) => s.id);

  it('omits mission sessions from the plain list', async () => {
    const res = await rpc('sessions/list', {});
    expect(res.status).toBe(200);
    expect(ids(res.body)).toContain(webId);
    expect(ids(res.body)).not.toContain(missionId);
  });

  it('omits mission sessions from a q search', async () => {
    const res = await rpc('sessions/list', { q: 'pineapple' });
    expect(res.status).toBe(200);
    expect(ids(res.body)).toContain(webId);
    expect(ids(res.body)).not.toContain(missionId);
  });

  it('still serves a mission session by id', async () => {
    const res = await rpc('sessions/get', { id: missionId });
    expect(res.status).toBe(200);
    expect(((res.body.json ?? {}).session as { id: string } | undefined)?.id).toBe(missionId);
  });

  it('omits mission sessions from a bearer sessions:read list', async () => {
    const { secret } = await keys.create({ name: 'reader', scopes: ['sessions:read'] });
    const res = await rpc('sessions/list', {}, { cookie: '', authorization: `Bearer ${secret}` });
    expect(res.status).toBe(200);
    expect(ids(res.body)).toContain(webId);
    expect(ids(res.body)).not.toContain(missionId);
  });

  it('chat.send refuses a mission session and a goal session', async () => {
    const buffer = new SessionStreamBuffer<SseEvent>();
    const activityBuffer = new SessionStreamBuffer<ActivityEvent>();
    const service = new ChatService({
      loop: makeStubAgentLoop({ events: [{ type: 'done', text: 'ok', turnCount: 1 }] }),
      sessions: new ChatRepository(store),
      buffer,
      activityBuffer,
      defaults: { model: 'claude-test', provider: 'anthropic' },
    });
    const goal = await mk('goal:g1:attempt-1');
    const mission = await store.getSession(missionId);
    try {
      const refusedMission = await service
        .send({ sessionId: missionId, clientId: 't', text: 'hi' })
        .catch((e: unknown) => e);
      expect(isEthosError(refusedMission)).toBe(true);
      expect(String((refusedMission as { cause?: unknown }).cause)).toBe(MISSION_SESSION_REFUSAL);
      const refusedGoal = await service
        .send({ sessionId: goal.id, clientId: 't', text: 'hi' })
        .catch((e: unknown) => e);
      expect(isEthosError(refusedGoal)).toBe(true);
      // nothing was appended to either session
      expect((await store.getMessages(goal.id)).length).toBe(0);
      expect((await store.getMessages(mission?.id ?? '')).length).toBe(1);
    } finally {
      buffer.destroy();
      activityBuffer.destroy();
    }
  });
});
