// Plan 08 Task 1.5.4 over the wire: `sandboxes.*` answers from the runtime createWebApi
// borrowed, `destroy` without `confirm: true` is refused by the schema before any provider call,
// and a Bearer API key is refused for the namespace and the SSE stream (no SCOPE_MAP entry).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore, SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import type { SandboxRuntime } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWebApi, WebTokenRepository } from '../../index';
import { sandboxWorld } from '../services/sandbox-world';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

const ORIGIN = 'http://localhost:3000';

describe('sandboxes RPC', () => {
  let dataDir: string;
  let sessions: SQLiteSessionStore;
  let keys: SqliteApiKeyStore;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-sandboxes-rpc-'));
    sessions = new SQLiteSessionStore(':memory:');
    keys = new SqliteApiKeyStore(':memory:');
  });

  afterEach(async () => {
    sessions.close();
    keys.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function boot(sandbox?: SandboxRuntime) {
    const { app } = createWebApi({
      dataDir,
      sessionStore: sessions,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: makeStubPersonalityRegistry(),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      apiKeys: keys,
      ...(sandbox ? { sandbox } : {}),
    });
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, {
      headers: { origin: ORIGIN, host: 'localhost:3000' },
    });
    const cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    const call = (method: string, input: unknown, auth: Record<string, string> = { cookie }) =>
      app.request(`/rpc/sandboxes/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          host: 'localhost:3000',
          ...auth,
        },
        body: JSON.stringify({ json: input }),
      });
    return { app, call, cookie };
  }

  it('list answers from the borrowed runtime', async () => {
    const { rt } = await sandboxWorld();
    const { call } = await boot(rt);
    const res = await call('list', undefined);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { json: { live: boolean; workspaces: { key: string }[] } };
    expect(body.json.live).toBe(true);
    expect(body.json.workspaces.map((w) => w.key)).toContain('goal:run');
  });

  it('destroy without confirm: true is a 400 and makes no provider call', async () => {
    const { rt, fake } = await sandboxWorld();
    const { call } = await boot(rt);
    for (const input of [{ key: 'session:s1' }, { key: 'session:s1', confirm: false }]) {
      const res = await call('destroy', input);
      expect(res.status).toBe(400);
    }
    expect(fake.calls.filter((c) => c.method === 'destroy')).toHaveLength(0);
  });

  it('destroy of a running goal without force is a refusal; with force it destroys', async () => {
    const { rt, fake } = await sandboxWorld();
    const { call } = await boot(rt);
    const no = (await (await call('destroy', { key: 'goal:run', confirm: true })).json()) as {
      json: { ok: boolean; reason?: string };
    };
    expect(no.json).toMatchObject({ ok: false, reason: 'goal-running' });
    const yes = await call('destroy', { key: 'goal:run', confirm: true, force: true });
    expect(((await yes.json()) as { json: { ok: boolean } }).json.ok).toBe(true);
    expect(fake.calls.filter((c) => c.method === 'destroy')).toHaveLength(1);
  });

  it('with no runtime borrowed, get is 503 NOT_CONFIGURED and list says live false', async () => {
    const { call } = await boot();
    const list = (await (await call('list', undefined)).json()) as { json: { live: boolean } };
    expect(list.json.live).toBe(false);
    const res = await call('get', { key: 'goal:x' });
    expect(res.status).toBe(503);
  });

  it('a Bearer key is refused for every method and for the activity stream', async () => {
    const { rt, fake } = await sandboxWorld();
    const { app, call } = await boot(rt);
    const { secret } = await keys.create({
      name: 'broad',
      scopes: ['sessions:read', 'sessions:write', 'tools:approve', 'chat:send'],
    });
    const bearer = { authorization: `Bearer ${secret}` };
    for (const [method, input] of [
      ['list', undefined],
      ['hibernate', { key: 'goal:run' }],
      ['destroy', { key: 'goal:run', confirm: true, force: true }],
      ['inspect', { key: 'goal:run', op: 'ls' }],
    ] as const) {
      expect((await call(method, input, bearer)).status).toBe(403);
    }
    const sse = await app.request(`/sse/sandboxes/${encodeURIComponent('goal:run')}/activity`, {
      headers: bearer,
    });
    expect(sse.status).toBe(403);
    expect(
      fake.calls.filter((c) => c.method === 'destroy' || c.method === 'hibernate'),
    ).toHaveLength(1);
  });
});
