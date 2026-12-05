import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCookieVerifier } from '../../middleware/cookie-verifier';
import { dualAuth, resolveScope } from '../../middleware/dual-auth';
import { errorHandler } from '../../middleware/error-envelope';
import { WebSessionStore } from '../../repositories/web-session.store';
import { WebTokenRepository } from '../../repositories/web-token.repository';

// WEB-001 — bearer scope enforcement must FAIL CLOSED for unmapped methods in a
// mapped namespace, and every legitimately-mapped method must work with a key
// that holds the mapped scope.

describe('dualAuth scope enforcement (WEB-001)', () => {
  let store: SqliteApiKeyStore;
  let app: Hono;

  async function key(scopes: string[]): Promise<string> {
    const created = await store.create({ name: `k-${scopes.join(',')}`, scopes });
    return created.secret;
  }

  function call(path: string, secret: string, method: 'POST' | 'GET' = 'POST') {
    return app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
      },
      ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
    });
  }

  beforeEach(async () => {
    store = new SqliteApiKeyStore(':memory:');
    app = new Hono();
    app.onError(errorHandler);
    const dir = mkdtempSync(join(tmpdir(), 'ethos-scope-'));
    const tokens = new WebTokenRepository({ dataDir: dir, storage: new FsStorage() });
    const sessions = new WebSessionStore({ dataDir: dir, storage: new FsStorage() });
    const dual = dualAuth({
      verifyCookie: createCookieVerifier({ tokens, sessions }),
      apiKeys: store,
      scopeForPath: resolveScope,
    });
    app.use('/rpc/*', dual);
    app.use('/sse/*', dual);
    // Stub handlers — reachable only if middleware passes.
    app.post('/rpc/sessions/export', (c) => c.json({ ok: true }));
    app.post('/rpc/sessions/pin', (c) => c.json({ ok: true }));
    app.post('/rpc/sessions/messages', (c) => c.json({ ok: true }));
    app.post('/rpc/chat/steer', (c) => c.json({ ok: true }));
    app.post('/rpc/personalities/create', (c) => c.json({ ok: true }));
    app.get('/sse/sessions/abc123', (c) => c.json({ ok: true }));
    app.post('/rpc/outbox/approve', (c) => c.json({ ok: true }));
    app.post('/rpc/goals/checks/approve', (c) => c.json({ ok: true }));
    app.post('/rpc/decisions/setKey', (c) => c.json({ ok: true }));
    app.post('/rpc/decisions/test', (c) => c.json({ ok: true }));
    app.post('/rpc/decisions/remove', (c) => c.json({ ok: true }));
  });

  afterEach(() => {
    store.close();
  });

  it('sessions.export works with a sessions:read key (newly mapped)', async () => {
    const res = await call('/rpc/sessions/export', await key(['sessions:read']));
    expect(res.status).toBe(200);
  });

  it('sessions.export is REJECTED for a key without sessions:read (was fail-open)', async () => {
    const res = await call('/rpc/sessions/export', await key(['personalities:read']));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('FORBIDDEN');
    expect(body.error).toMatch(/scope "sessions:read"/);
  });

  it('sessions.messages requires sessions:read, the same scope as sessions.get', async () => {
    expect((await call('/rpc/sessions/messages', await key(['sessions:read']))).status).toBe(200);
    expect((await call('/rpc/sessions/messages', await key(['chat:send']))).status).toBe(403);
    expect(resolveScope('sessions.messages')).toBe(resolveScope('sessions.get'));
  });

  it('sessions.pin requires sessions:write', async () => {
    expect((await call('/rpc/sessions/pin', await key(['sessions:write']))).status).toBe(200);
    expect((await call('/rpc/sessions/pin', await key(['sessions:read']))).status).toBe(403);
  });

  it('chat.steer works with chat:send (newly mapped)', async () => {
    expect((await call('/rpc/chat/steer', await key(['chat:send']))).status).toBe(200);
    expect((await call('/rpc/chat/steer', await key(['sessions:read']))).status).toBe(403);
  });

  // O-T9. The outbox namespace is deliberately UNMAPPED in SCOPE_MAP, like
  // `deliveries`: approving a publication is a human decision on the web UI, and
  // `ApiKeyScope` has no vocabulary for it. An API key must not be able to put
  // agent-drafted text in front of real people, so the fail-closed path is the
  // intended gate here, not an oversight. Cookie sessions (O-D5) are unaffected.
  it('outbox.approve is not reachable with any bearer key', async () => {
    const res = await call('/rpc/outbox/approve', await key(['sessions:read', 'tools:approve']));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('FORBIDDEN');
    expect(body.error).toMatch(/experimental/);
  });

  // Approving a goal's checks locks what will run and judge it; `GoalReviewWebService.approve` sends
  // `operator: true`, which is safe only because no bearer key reaches `goals.*` (the namespace is
  // unmapped in SCOPE_MAP, so dual-auth fails closed). This is the named pin for that claim.
  it('goals.checks.approve is not reachable with any bearer key', async () => {
    const res = await call(
      '/rpc/goals/checks/approve',
      await key(['sessions:read', 'tools:approve', 'chat:send']),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('FORBIDDEN');
  });

  // Settings › Models › decision models. Unmapped like `modelRegistry` and
  // `namedSecrets`: `setKey` writes a vault credential, `remove` deletes one
  // and edits config.yaml, and `test` spends the operator's provider credit,
  // so no API key reaches any of them.
  it.each(['setKey', 'remove', 'test'])(
    'decisions.%s is not reachable with any bearer key',
    async (m) => {
      const res = await call(`/rpc/decisions/${m}`, await key(['sessions:read', 'tools:approve']));
      expect(res.status).toBe(403);
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe('FORBIDDEN');
    },
  );

  it('personalities.create is cookie-only — rejected for any bearer key', async () => {
    const res = await call('/rpc/personalities/create', await key(['personalities:read']));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('FORBIDDEN');
    expect(body.error).toMatch(/cookie authentication/i);
  });

  it('SSE /sse/sessions/:id requires sessions:read', async () => {
    expect((await call('/sse/sessions/abc123', await key(['sessions:read']), 'GET')).status).toBe(
      200,
    );
    const denied = await call('/sse/sessions/abc123', await key(['chat:send']), 'GET');
    expect(denied.status).toBe(403);
    const body = (await denied.json()) as { code: string; error: string };
    expect(body.error).toMatch(/scope "sessions:read"/);
  });

  // `node:host` is a route-level scope (the laptop-node socket), like `cron`:
  // it has no SCOPE_MAP entry, so it grants nothing on any RPC method.
  it('a node:host-only key is 403 on sessions.list', async () => {
    app.post('/rpc/sessions/list', (c) => c.json({ ok: true }));
    const res = await call('/rpc/sessions/list', await key(['node:host']));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('FORBIDDEN');
    expect(body.error).toMatch(/scope "sessions:read"/);
  });
});
