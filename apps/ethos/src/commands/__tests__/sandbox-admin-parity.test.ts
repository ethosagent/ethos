// Plan 08 Task 1.5.4 (S17), the CLI half of the parity: `ethos sandbox ls --json` and
// `show --json` print exactly what the shared service returns (packages/wiring/src/sandbox-admin.ts),
// the same functions the web `sandboxes.list`/`get` call
// (apps/web-api/src/__tests__/services/sandboxes.service.test.ts pins the web half).
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { composeSandbox, sandboxListDoc, showWorkspace } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { runSandbox } from '../sandbox';

const SECRETS = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
const NOW = 1_000_000_000_000;

describe('ethos sandbox and the shared service print the same documents', () => {
  it('ls --json == sandboxListDoc; show --json == showWorkspace (running, hibernated, lost)', async () => {
    const fake = createFakeSandboxProvider({ mode: 'filesystem' });
    const ledger = createMemoryLedger();
    const make = () => {
      const registry = new DefaultSandboxProviderRegistry();
      registry.register('fake', () => fake);
      return composeSandbox({
        sandbox: { provider: 'fake' },
        registry,
        dataDir: '/s',
        storage: new InMemoryStorage(),
        secrets: SECRETS,
        logger: noopLogger,
        ledger,
        startReapers: false,
      });
    };
    const seed = make();
    const backend = await seed.backendFor('fake');
    for (const key of ['goal:run', 'session:s1', 'goal:lost']) {
      await collectExec(backend.exec('echo hi', { workspaceKey: key }));
    }
    await (await seed.managerFor('fake')).hibernate('session:s1', 'test');
    ledger.transition('goal:lost', undefined, ['running'], 'lost');

    const lines: string[] = [];
    const deps = {
      openRuntime: async () => ({ rt: make(), providers: ['fake'] }),
      log: (l: string) => lines.push(l),
      now: () => NOW,
    };
    const reference = make();
    await runSandbox(['ls', '--json'], deps);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual(await sandboxListDoc(reference, NOW));
    lines.length = 0;
    await runSandbox(['show', 'session:s1', '--json'], deps);
    const shown = await showWorkspace(reference, 'session:s1', NOW);
    expect(shown.ok).toBe(true);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual(shown.ok ? shown.workspace : null);
  });
});
