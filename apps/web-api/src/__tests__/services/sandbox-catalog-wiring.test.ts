// Plan 08 Task 0.11 carry-over 3 — the web-api seam: `ExecutionService` lists the
// wiring's `sandboxCatalog()`, the dev `fake` only under the flag, and a hung
// provider's `isAvailable()` is bounded so a Settings load cannot hang.
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { createFakeSandboxProvider } from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { sandboxCatalog } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { ExecutionService } from '../../services/execution.service';

function service(catalog: ReturnType<typeof sandboxCatalog>, dev: readonly string[]) {
  return new ExecutionService({
    config: { read: async () => null },
    personalities: { list: () => [] },
    sandboxCatalog: catalog,
    devSandboxProviders: dev,
  });
}

const base = {
  storage: new InMemoryStorage(),
  dataDir: '/data',
  secrets: new InMemorySecretsResolver(),
  logger: noopLogger,
};

describe('execution.sandboxProviders over the wiring catalog', () => {
  it('lists the dev fake only when the flag names it', async () => {
    expect(
      await service(sandboxCatalog({ ...base, devProviders: [] }), []).sandboxProviders(),
    ).toEqual([]);
    const on = await service(sandboxCatalog({ ...base, devProviders: ['fake'] }), [
      'fake',
    ]).sandboxProviders();
    expect(on.map((e) => [e.name, e.source, e.available])).toEqual([['fake', 'dev', true]]);
  });

  it('a provider whose isAvailable hangs is listed unavailable within the bound', async () => {
    const registry = new DefaultSandboxProviderRegistry();
    registry.register('acme/slow', () => ({
      ...createFakeSandboxProvider({ mode: 'none', name: 'acme/slow' }),
      isAvailable: () => new Promise<boolean>(() => undefined),
    }));
    const t0 = Date.now();
    const list = await service(
      sandboxCatalog({ ...base, devProviders: [], registry, timeoutMs: 50 }),
      [],
    ).sandboxProviders();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(list.map((e) => [e.name, e.source, e.available])).toEqual([
      ['acme/slow', 'plugin', false],
    ]);
  });
});
