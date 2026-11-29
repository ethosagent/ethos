// Plan 08 Wave 1.5, open question 2 — web-api borrows the serving process's live
// `SandboxRuntime` (`createWebApi({ sandbox })`, services/sandbox-runtime.ts)
// instead of composing a second one on the same `sandboxes.db`: the Settings
// catalog's metrics come from the borrowed runtime's ledger and no
// `sandboxes.db` handle is opened; without one, the old read-only path answers.
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore } from '@ethosagent/session-sqlite';
import { FsStorage, InMemorySecretsResolver } from '@ethosagent/storage-fs';
import type { SandboxRuntime } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebApi, WebTokenRepository } from '../../index';
import { ExecutionService } from '../../services/execution.service';
import { sandboxCatalogOptions } from '../../services/sandbox-providers.service';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

const metric = (provider: string, workspaces: number) => ({
  provider,
  workspaces,
  restores: 0,
  restoreP50Ms: null,
  restoreP95Ms: null,
  pauseRefusals: 0,
  downgrades: 0,
  seedSnapshots: 0,
});

function liveRuntime(workspaces: number) {
  const metrics = vi.fn(async (names?: readonly string[]) =>
    (names ?? []).map((n) => metric(n, workspaces)),
  );
  return { runtime: { metrics } as unknown as SandboxRuntime, metrics };
}

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ethos-sandbox-borrow-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('the borrowed sandbox runtime', () => {
  it('sandboxCatalogOptions reads metrics from the source, resolved per call', async () => {
    const live = liveRuntime(3);
    let bound: SandboxRuntime | undefined;
    const opts = sandboxCatalogOptions(
      { env: {}, storage: new FsStorage(), dataDir, secrets: new InMemorySecretsResolver() },
      () => bound,
    );
    const service = (o: typeof opts) =>
      new ExecutionService({
        config: { read: async () => null },
        personalities: { list: () => [] },
        ...o,
      });
    // Nothing bound yet: the read-only path, no file created.
    expect((await service(opts).sandboxProviders())[0]?.metrics.workspaces).toBe(0);
    expect(live.metrics).not.toHaveBeenCalled();
    bound = live.runtime;
    const later = sandboxCatalogOptions(
      { env: {}, storage: new FsStorage(), dataDir, secrets: new InMemorySecretsResolver() },
      () => bound,
    );
    expect((await service(later).sandboxProviders())[0]?.metrics.workspaces).toBe(3);
    expect(live.metrics).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dataDir, 'sandboxes.db'))).toBe(false);
  });

  it('createWebApi({ sandbox }) answers execution.sandboxProviders from the live runtime', async () => {
    const live = liveRuntime(7);
    const store = new SQLiteSessionStore(':memory:');
    const { app, dispose } = createWebApi({
      dataDir,
      sessionStore: store,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: makeStubPersonalityRegistry(),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      sandbox: live.runtime,
    });
    try {
      const token = await new WebTokenRepository({
        dataDir,
        storage: new FsStorage(),
      }).getOrCreate();
      const headers = { origin: 'http://localhost:3000', host: 'localhost:3000' };
      const exchange = await app.request(`/auth/exchange?t=${token}`, { headers });
      const cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
      const res = await app.request('/rpc/execution/sandboxProviders', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', cookie },
        body: JSON.stringify({ json: {} }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { json: Array<{ metrics: { workspaces: number } }> };
      expect(body.json.length).toBeGreaterThan(0);
      expect(body.json.every((e) => e.metrics.workspaces === 7)).toBe(true);
      expect(live.metrics).toHaveBeenCalled();
      expect(existsSync(join(dataDir, 'sandboxes.db'))).toBe(false);
    } finally {
      await dispose();
      store.close();
    }
  });
});
