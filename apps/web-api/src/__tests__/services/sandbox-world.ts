// Test world for the sandboxes surfaces (plan 08 Task 1.5.4): one memory ledger, the fake
// provider, a real `composeSandbox` runtime, and three rows (a running goal, a hibernated
// session, a lost goal). Not a test file itself.
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { SecretsResolver } from '@ethosagent/types';
import { composeSandbox, type SandboxRuntime } from '@ethosagent/wiring';
import { SandboxesService } from '../../services/sandboxes.service';

export const TOKEN = 'tok_bound_value_0123456789abcdef';

export const secrets: SecretsResolver = {
  get: async (ref) => (ref === 'vault/tok' ? TOKEN : null),
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => [],
};

export async function sandboxWorld(opts: { rows?: boolean } = {}) {
  const fake: FakeSandboxProvider = createFakeSandboxProvider({ mode: 'filesystem' });
  const ledger = createMemoryLedger();
  const registry = new DefaultSandboxProviderRegistry();
  registry.register('fake', () => fake);
  const config = { provider: 'fake', env: { TOK: '${secrets:vault/tok}' } };
  const rt: SandboxRuntime = composeSandbox({
    sandbox: config,
    registry,
    dataDir: '/s',
    storage: new InMemoryStorage(),
    secrets,
    logger: noopLogger,
    ledger,
    startReapers: false,
  });
  if (opts.rows !== false) {
    const backend = await rt.backendFor('fake');
    await collectExec(backend.exec('echo hi', { workspaceKey: 'goal:run' }));
    await collectExec(backend.exec('echo hi', { workspaceKey: 'session:s1' }));
    await collectExec(backend.exec('echo hi', { workspaceKey: 'goal:lost' }));
    await (await rt.managerFor('fake')).hibernate('session:s1', 'test');
    ledger.transition('goal:lost', undefined, ['running'], 'lost');
  }
  let runtime: SandboxRuntime | undefined = rt;
  const service = new SandboxesService({
    runtime: () => runtime,
    secrets,
    readSandboxConfig: async () => config,
    catalog: async () => [],
    devProviders: ['fake'],
    ledgerExists: async () => true,
    clock: () => 1_000_000_000_000,
  });
  return {
    rt,
    fake,
    ledger,
    service,
    config,
    unbind: () => {
      runtime = undefined;
    },
  };
}
