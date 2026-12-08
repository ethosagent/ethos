// Plan 08 Task 0.11 carry-over 3 — the web-api seam: `ExecutionService` lists the
// wiring's `sandboxCatalog()`, the dev `fake` only under the flag, and a hung
// provider's `isAvailable()` is bounded so a Settings load cannot hang.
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

// Every built-in (Waves 1-2) is listed, unavailable while the vault holds no credential. Fly
// Machines is listed but not offered until its live exec check (sandbox-builtins.ts).
const BUILTINS = [
  ['agentcore', 'builtin', false],
  ['daytona', 'builtin', false],
  // `docker` is local: it is available whenever Docker is running on the machine, so its row says
  // `null` and `row` below maps it the same way; the cloud providers must read unavailable offline.
  ['docker', 'builtin', null],
  ['e2b', 'builtin', false],
  ['fly-machines', 'builtin', false],
  ['modal', 'builtin', false],
  ['vercel', 'builtin', false],
];

const row = (e: { name: string; source: string; available: boolean }) => [
  e.name,
  e.source,
  e.name === 'docker' ? null : e.available,
];

describe('execution.sandboxProviders over the wiring catalog', () => {
  it('lists the dev fake only when the flag names it', async () => {
    const off = await service(sandboxCatalog({ ...base, devProviders: [] }), []).sandboxProviders();
    expect(off.map(row)).toEqual(BUILTINS);
    expect(off.filter((e) => !e.offered).map((e) => e.name)).toEqual(['fly-machines']);
    expect(off.every((e) => !e.liveVerified)).toBe(true);
    const on = await service(sandboxCatalog({ ...base, devProviders: ['fake'] }), [
      'fake',
    ]).sandboxProviders();
    expect(on.map(row)).toEqual([
      ...BUILTINS.slice(0, 4),
      ['fake', 'dev', true],
      ...BUILTINS.slice(4),
    ]);
  });

  it('a provider whose isAvailable hangs is listed unavailable within the bound', async () => {
    const providers = {
      'acme/slow': () => ({
        ...createFakeSandboxProvider({ mode: 'none', name: 'acme/slow' }),
        isAvailable: () => new Promise<boolean>(() => undefined),
      }),
    };
    const t0 = Date.now();
    const list = await service(
      sandboxCatalog({ ...base, devProviders: [], providers, timeoutMs: 50 }),
      [],
    ).sandboxProviders();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(list.map(row)).toEqual([['acme/slow', 'plugin', false], ...BUILTINS]);
  });
});
