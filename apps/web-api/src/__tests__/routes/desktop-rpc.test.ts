import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { SQLiteSessionStore, SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import { DESKTOP_RPC_ERRORS, DESKTOP_VNC_SOCKET_PATH } from '@ethosagent/web-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type {
  DesktopLockState,
  DesktopLockView,
  DesktopStepRecord,
  DesktopViewRegistry,
  DesktopViewSnapshot,
} from '../../desktop/registry';
import { createWebApi, WebTokenRepository } from '../../index';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

// plan 08 Task 6.3: the `desktop.*` RPCs and `GET /desktop/frames/...` over the real web-api app,
// behind cookie auth and CSRF, against a fake registry. Every status code of the plan's table
// (DESKTOP_RPC_ERRORS) is asserted here; the recording of take-over and hand-back as `human` rows
// is the manager's (extensions/tools-desktop/src/__tests__/view-registry.test.ts).

const ORIGIN = 'http://localhost:3000';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

class LockHeldError extends Error {
  readonly desktopCode = 'lock_held';
}

class FakeRegistry implements DesktopViewRegistry {
  lock: DesktopLockView = { holder: 'idle' };
  running = new Set<string>();
  steps: DesktopStepRecord[] = [];
  framed: DesktopStepRecord | null = null;
  frames = new Map<string, Uint8Array>();
  stopped: string[] = [];
  calls: string[] = [];
  private listeners = new Set<(id: string, from: DesktopLockState, to: DesktopLockState) => void>();
  snapshot(id: string): DesktopViewSnapshot | undefined {
    return this.running.has(id)
      ? {
          lock: this.lock,
          screen: { width: 1280, height: 800 },
          run: { runSeq: 3, step: 14, maxSteps: 80 },
          network: 'none',
          guarded: false,
        }
      : undefined;
  }
  async openVnc(): Promise<Duplex> {
    return new Duplex({ read() {}, write: (_c, _e, cb) => cb() });
  }
  async takeover(id: string, viewerId: string): Promise<{ since: number }> {
    this.calls.push(`takeover:${viewerId}`);
    if (this.lock.holder === 'human' && this.lock.viewerId !== viewerId)
      throw new LockHeldError('x');
    this.set(id, { holder: 'human', viewerId, since: Date.UTC(2026, 10, 27, 10, 4, 11) });
    return { since: Date.UTC(2026, 10, 27, 10, 4, 11) };
  }
  handback(id: string, viewerId: string): void {
    this.calls.push(`handback:${viewerId}`);
    if (this.lock.holder === 'human' && this.lock.viewerId !== viewerId)
      throw new LockHeldError('x');
    this.set(id, { holder: 'idle' });
  }
  async stop(id: string): Promise<boolean> {
    this.stopped.push(id);
    return this.running.delete(id);
  }
  onLockTransition(
    l: (id: string, from: DesktopLockState, to: DesktopLockState) => void,
  ): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  async listSteps(_id: string, runSeq?: number): Promise<DesktopStepRecord[]> {
    return this.steps.filter((s) => runSeq === undefined || s.runSeq === runSeq);
  }
  async latestFramedStep(_id: string): Promise<DesktopStepRecord | null> {
    return this.framed;
  }
  async readFrame(id: string, runSeq: number, step: number): Promise<Uint8Array | null> {
    return this.frames.get(`${id}/${runSeq}/${step}`) ?? null;
  }
  private set(id: string, to: DesktopLockView): void {
    const label = (l: DesktopLockView): DesktopLockState =>
      l.holder === 'human' ? `human:${l.viewerId}` : l.holder;
    const from = label(this.lock);
    this.lock = to;
    for (const l of this.listeners) l(id, from, label(to));
  }
}

describe('desktop RPC and frames route', () => {
  let dataDir: string;
  let sessions: SQLiteSessionStore;
  let keys: SqliteApiKeyStore;
  let registry: FakeRegistry;
  let app: ReturnType<typeof createWebApi>['app'];
  let created: ReturnType<typeof createWebApi>;
  let server: Server;
  let cookie: string;
  let sessionId: string;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-desktop-rpc-'));
    sessions = new SQLiteSessionStore(':memory:');
    keys = new SqliteApiKeyStore(':memory:');
    registry = new FakeRegistry();
    created = createWebApi({
      dataDir,
      sessionStore: sessions,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: makeStubPersonalityRegistry([{ id: 'engineer', name: 'Engineer' }]),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      apiKeys: keys,
      desktopSessions: registry,
    });
    app = created.app;
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, {
      headers: { origin: ORIGIN, host: 'localhost:3000' },
    });
    cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    const s = await sessions.createSession({
      key: 'web:desktop-test',
      platform: 'web',
      provider: 'anthropic',
      model: 'claude-test',
      workingDir: '/tmp',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        estimatedCostUsd: 0,
        apiCallCount: 0,
        compactionCount: 0,
      },
    });
    sessionId = s.id;
    registry.running.add(sessionId);
    server = createServer();
    created.desktopSocket.attach(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  });

  afterEach(async () => {
    for (const s of sockets) {
      s.on('error', () => undefined);
      s.terminate();
    }
    sockets.length = 0;
    await created.desktopSocket.close();
    await new Promise<void>((r) => server.close(() => r()));
    sessions.close();
    keys.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call<T = Record<string, unknown>>(
    method: string,
    input: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await app.request(`/rpc/desktop/${method}`, {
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
    const parsed = (await res.json()) as { json?: T & { code?: string; message?: string } };
    return { status: res.status, body: parsed.json ?? ({} as never) };
  }

  /** A live viewer: a real socket on the lane, resolved with its server-issued id. */
  async function viewer(id = sessionId): Promise<string> {
    const port = (server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}${DESKTOP_VNC_SOCKET_PATH}?sessionId=${id}`, {
      headers: { cookie },
    });
    sockets.push(ws);
    return new Promise((resolve, reject) => {
      ws.once('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) return reject(new Error('expected hello'));
        const parsed: unknown = JSON.parse(data.toString('utf8'));
        const viewerId =
          typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'viewerId') : null;
        if (typeof viewerId === 'string') resolve(viewerId);
        else reject(new Error('no viewer id'));
      });
      ws.once('close', (code) => reject(new Error(`closed ${code}`)));
    });
  }

  describe('auth', () => {
    it('401 without a cookie', async () => {
      const res = await app.request('/rpc/desktop/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, host: 'localhost:3000' },
        body: JSON.stringify({ json: { sessionId } }),
      });
      expect(res.status).toBe(401);
    });

    it('a bearer key is refused for the whole namespace', async () => {
      const { secret } = await keys.create({
        name: 'wide',
        scopes: ['sessions:read', 'sessions:write', 'chat:send'],
      });
      const res = await app.request('/rpc/desktop/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify({ json: { sessionId } }),
      });
      expect(res.status).toBe(403);
    });

    it('desktop.stop is mutating: a missing or hostile Origin is refused (CSRF), and nothing stops', async () => {
      const bare = await app.request('/rpc/desktop/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, host: 'localhost:3000' },
        body: JSON.stringify({ json: { sessionId } }),
      });
      expect(bare.status).toBe(401);
      const hostile = await call('stop', { sessionId }, { origin: 'https://evil.example' });
      expect([401, 403]).toContain(hostile.status);
      expect(registry.stopped).toEqual([]);
    });
  });

  describe('status', () => {
    it('200 for a running desktop, and a human lock carries no viewer id', async () => {
      const ok = await call('status', { sessionId });
      expect(ok).toMatchObject({
        status: 200,
        body: {
          state: 'running',
          lock: { holder: 'idle' },
          screen: { width: 1280, height: 800 },
          run: { runSeq: 3, step: 14, maxSteps: 80 },
          network: 'none',
          guarded: false,
          viewers: 0,
          frame: null,
        },
      });
      registry.lock = { holder: 'human', viewerId: 'secret-token', since: Date.UTC(2026, 10, 27) };
      const human = await call<{ lock: Record<string, unknown> }>('status', { sessionId });
      expect(human.body.lock).toEqual({ holder: 'human', since: '2026-11-27T00:00:00.000Z' });
      expect(JSON.stringify(human.body)).not.toContain('secret-token');
    });

    it('frame is desktopFramePath of latestFramedStep, null when there is none', async () => {
      const none = await call<{ frame: string | null }>('status', { sessionId });
      expect(none.body.frame).toBeNull();
      const base = { runSeq: 3, ts: 0, tool: 't', effect: 'none', approval: 'none' } as const;
      registry.framed = { ...base, step: 1, actor: 'agent', framePath: 'f/1.png' };
      const r = await call<{ frame: string | null }>('status', { sessionId });
      expect(r.body.frame).toBe(`/desktop/frames/${sessionId}/3/1.png`);
    });

    it('counts live viewers', async () => {
      await viewer();
      await viewer();
      expect((await call<{ viewers: number }>('status', { sessionId })).body.viewers).toBe(2);
    });

    it('404 for a session the caller cannot see', async () => {
      const r = await call('status', { sessionId: 'no-such-session' });
      expect(r.status).toBe(DESKTOP_RPC_ERRORS.unknownSession.status);
      expect(r.body.code).toBe('NOT_FOUND');
    });

    it('409 session_unavailable for a visible session whose desktop this process does not own', async () => {
      registry.running.clear();
      const r = await call('status', { sessionId });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('CONFLICT');
      expect(r.body.message).toMatch(/another process/);
    });
  });

  describe('takeover and handback', () => {
    it('takeover with a live viewer id hands the lock to that viewer', async () => {
      const viewerId = await viewer();
      const r = await call('takeover', { sessionId, viewerId });
      expect(r).toMatchObject({
        status: 200,
        body: { lock: { holder: 'human', viewerId, since: '2026-11-27T10:04:11.000Z' } },
      });
      expect(registry.calls).toEqual([`takeover:${viewerId}`]);
    });

    it('403 for a viewer id that is not a live socket of that session; the registry is never asked', async () => {
      const r = await call('takeover', { sessionId, viewerId: 'made-up' });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('FORBIDDEN');
      expect(registry.calls).toEqual([]);
    });

    it('409 lock_held when another viewer holds it', async () => {
      const a = await viewer();
      const b = await viewer();
      await call('takeover', { sessionId, viewerId: a });
      const r = await call('takeover', { sessionId, viewerId: b });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('CONFLICT');
    });

    it('412 not_running when no desktop is up', async () => {
      const viewerId = await viewer();
      registry.running.clear();
      const r = await call('takeover', { sessionId, viewerId });
      expect(r.status).toBe(412);
      expect(r.body.code).toBe('PRECONDITION_FAILED');
    });

    it('404 takeover for an unknown session', async () => {
      expect((await call('takeover', { sessionId: 'nope', viewerId: 'v' })).status).toBe(404);
    });

    it('handback returns the lock to the agent; 403 for a viewer that is not the holder', async () => {
      const a = await viewer();
      const b = await viewer();
      await call('takeover', { sessionId, viewerId: a });
      const wrong = await call('handback', { sessionId, viewerId: b });
      expect(wrong.status).toBe(403);
      expect(wrong.body.code).toBe('FORBIDDEN');
      expect(registry.lock.holder).toBe('human');
      const ok = await call('handback', { sessionId, viewerId: a });
      expect(ok).toMatchObject({ status: 200, body: { lock: { holder: 'agent' } } });
      expect(registry.lock.holder).toBe('idle');
    });

    it('handback after the lock already returned is not an error', async () => {
      const a = await viewer();
      const ok = await call('handback', { sessionId, viewerId: a });
      expect(ok).toMatchObject({ status: 200, body: { lock: { holder: 'agent' } } });
    });
  });

  describe('stop', () => {
    it('stops the desktop and reports it', async () => {
      expect(await call('stop', { sessionId })).toMatchObject({
        status: 200,
        body: { stopped: true },
      });
      expect(await call('stop', { sessionId })).toMatchObject({
        status: 200,
        body: { stopped: false },
      });
    });

    it('404 for an unknown session', async () => {
      expect((await call('stop', { sessionId: 'nope' })).status).toBe(404);
    });
  });

  describe('steps', () => {
    const row = (runSeq: number, step: number, over: Partial<DesktopStepRecord> = {}) => ({
      runSeq,
      step,
      ts: Date.UTC(2026, 10, 27, 10, 0, step),
      actor: 'agent' as const,
      tool: 'desktop_click',
      effect: 'edit',
      approval: 'none' as const,
      framePath: `desktop/recordings/abc/${runSeq}/${step}.png`,
      ...over,
    });

    it('lists steps with frame URLs, falls back to unknown for an unrecognised effect, and pages', async () => {
      registry.steps = [
        row(1, 1),
        row(1, 2, { framePath: null, effect: 'weird' }),
        row(2, 1, { actor: 'human', tool: 'desktop_takeover', effect: 'none' }),
      ];
      const first = await call<{
        steps: Array<Record<string, unknown>>;
        next: string | null;
      }>('steps', { sessionId, limit: 2 });
      expect(first.status).toBe(200);
      expect(first.body.steps).toEqual([
        {
          runSeq: 1,
          step: 1,
          ts: '2026-11-27T10:00:01.000Z',
          actor: 'agent',
          tool: 'desktop_click',
          effect: 'edit',
          approval: 'none',
          frame: `/desktop/frames/${sessionId}/1/1.png`,
        },
        expect.objectContaining({ step: 2, effect: 'unknown', frame: null }),
      ]);
      expect(first.body.next).toBe('1:2');
      const second = await call<{ steps: Array<Record<string, unknown>>; next: string | null }>(
        'steps',
        { sessionId, limit: 2, cursor: first.body.next },
      );
      expect(second.body.steps).toEqual([
        expect.objectContaining({ runSeq: 2, step: 1, actor: 'human', tool: 'desktop_takeover' }),
      ]);
      expect(second.body.next).toBeNull();
      const run2 = await call<{ steps: unknown[] }>('steps', { sessionId, runSeq: 2 });
      expect(run2.body.steps).toHaveLength(1);
    });

    it('404 for a session the caller cannot see, and a stopped desktop still lists its history', async () => {
      expect((await call('steps', { sessionId: 'nope' })).status).toBe(404);
      registry.running.clear();
      registry.steps = [row(1, 1)];
      expect((await call<{ steps: unknown[] }>('steps', { sessionId })).body.steps).toHaveLength(1);
    });
  });

  describe('GET /desktop/frames/:sessionId/:runSeq/:step.png', () => {
    const get = (path: string, withCookie = true) =>
      app.request(path, {
        headers: { ...(withCookie ? { cookie } : {}), host: 'localhost:3000' },
      });

    it('serves the PNG with a private one-hour cache', async () => {
      registry.frames.set(`${sessionId}/3/14`, PNG);
      const res = await get(`/desktop/frames/${sessionId}/3/14.png`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    });

    it('401 without a cookie', async () => {
      registry.frames.set(`${sessionId}/3/14`, PNG);
      expect((await get(`/desktop/frames/${sessionId}/3/14.png`, false)).status).toBe(401);
    });

    it('404 for an unseen session, a missing frame, and malformed paths alike', async () => {
      registry.frames.set(`nope/3/14`, PNG);
      expect((await get('/desktop/frames/nope/3/14.png')).status).toBe(404);
      expect((await get(`/desktop/frames/${sessionId}/3/15.png`)).status).toBe(404);
      expect((await get(`/desktop/frames/${sessionId}/3/14.jpg`)).status).toBe(404);
      expect((await get(`/desktop/frames/${sessionId}/x/14.png`)).status).toBe(404);
      expect((await get(`/desktop/frames/${sessionId}/3/-1.png`)).status).toBe(404);
    });
  });

  describe('no registry (a desktop another process owns)', () => {
    it('status is 409 session_unavailable and stop is too; steps are empty', async () => {
      const bare = createWebApi({
        dataDir,
        sessionStore: sessions,
        memoryBundle: makeStubMemoryBundle(),
        agentLoop: makeStubAgentLoop(),
        personalities: makeStubPersonalityRegistry([{ id: 'engineer', name: 'Engineer' }]),
        chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      });
      const token = await new WebTokenRepository({
        dataDir,
        storage: new FsStorage(),
      }).getOrCreate();
      const exchange = await bare.app.request(`/auth/exchange?t=${token}`, {
        headers: { origin: ORIGIN, host: 'localhost:3000' },
      });
      const c = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
      const post = (m: string) =>
        bare.app.request(`/rpc/desktop/${m}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: c,
            origin: ORIGIN,
            host: 'localhost:3000',
          },
          body: JSON.stringify({ json: { sessionId } }),
        });
      expect((await post('status')).status).toBe(409);
      expect((await post('stop')).status).toBe(409);
      const steps = (await (await post('steps')).json()) as { json: { steps: unknown[] } };
      expect(steps.json.steps).toEqual([]);
      await bare.desktopSocket.close();
      await bare.dispose();
    });
  });
});
