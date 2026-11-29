// Plan 08 Task 0.11 (extends execution-dispose-ownership.test.ts): the routing
// disposes each sandbox backend exactly once, which hibernates and never
// destroys; the runtime then closes the ledger.
import { DefaultExecutionBackendRegistry } from '@ethosagent/core';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { composeSandbox } from '../compose-sandbox';
import { createExecutionRouting } from '../compose-tools';

const SECRETS: SecretsResolver = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;
const OTHER = { id: 'other', name: 'other', toolset: ['terminal'] } as never;

describe('sandbox dispose ownership', () => {
  it('routing.dispose() hibernates each sandbox backend once, destroys none, then the ledger closes', async () => {
    const registry = new DefaultSandboxProviderRegistry();
    let fake: FakeSandboxProvider | undefined;
    registry.register('fake', () => {
      fake = createFakeSandboxProvider({ mode: 'memory' });
      return fake;
    });
    const ledger = { ...createMemoryLedger(), close: vi.fn() };
    const rt = composeSandbox({
      sandbox: { for: { engineer: 'fake', other: 'fake' } },
      registry,
      dataDir: '/s',
      storage: new InMemoryStorage(),
      secrets: SECRETS,
      logger: noopLogger,
      ledger,
      startReapers: false,
    });
    const people: PersonalityConfig[] = [ENGINEER, OTHER];
    const routing = await createExecutionRouting({
      personalities: { get: (id) => people.find((p) => p.id === id) },
      activePerson: ENGINEER,
      registry: new DefaultExecutionBackendRegistry(),
      sandbox: rt,
      secrets: SECRETS,
      logger: noopLogger,
      substitutionVars: { ethosHome: '/s', cwd: '/tmp' },
      disableDocker: true,
      containerized: { env: {}, fileExists: () => false, readFile: () => null },
    });
    const sandboxBackend = await rt.backendFor('fake');
    const dispose = vi.spyOn(sandboxBackend, 'dispose');
    for (const id of ['engineer', 'other']) {
      const backend = (await routing.exec(id)).backend;
      if (!backend) throw new Error('no backend');
      await collectExec(backend.exec('echo hi > a.txt', { workspaceKey: `goal:${id}` }));
    }

    await routing.dispose();
    await routing.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    const methods = (fake?.calls ?? []).map((c) => c.method);
    expect(methods.filter((m) => m === 'hibernate')).toHaveLength(2);
    expect(methods).not.toContain('destroy');
    expect(ledger.close).not.toHaveBeenCalled();

    await rt.dispose();
    expect(ledger.close).toHaveBeenCalledTimes(1);
  });
});
