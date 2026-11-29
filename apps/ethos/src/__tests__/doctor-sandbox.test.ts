// Plan 08 Task 0.13 — the cloud sandbox rows of `ethos doctor`.
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { composeSandbox, type SandboxCatalogItem } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import {
  checkSandbox,
  type SandboxDoctorDeps,
  sandboxDoctorLines,
} from '../commands/doctor-sandbox';

const SECRETS = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
function plain(lines: string[]): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes.
  return lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

function deps(opts: { ledger?: boolean; dev?: string[]; lostGoal?: boolean; available?: boolean }) {
  const fake = createFakeSandboxProvider({ mode: 'filesystem', regions: ['us-east-1'] });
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
  const opened: string[] = [];
  const d: SandboxDoctorDeps = {
    devProviders: opts.dev ?? [],
    ledgerExists: async () => opts.ledger === true,
    openRuntime: async () => {
      opened.push('rt');
      const rt = make();
      if (opts.lostGoal) {
        const b = await rt.backendFor('fake');
        await collectExec(b.exec('echo', { workspaceKey: 'goal:g1' }));
        (await rt.managerFor('fake')).markLost('goal:g1', 'gone');
      }
      return rt;
    },
    catalog: async (): Promise<SandboxCatalogItem[]> => [
      {
        name: 'fake',
        available: opts.available ?? true,
        capabilities: fake.capabilities,
        source: 'dev',
      },
    ],
  };
  return { d, opened };
}

describe('doctor sandbox section', () => {
  it('is silent with no provider configured and no ledger', async () => {
    const { d } = deps({});
    const r = await checkSandbox(null, d);
    expect(sandboxDoctorLines(r)).toEqual([]);
  });

  it('never opens (creates) the ledger when sandboxes.db does not exist', async () => {
    const { d, opened } = deps({ dev: ['fake'] });
    const r = await checkSandbox({ executionSandbox: { provider: 'fake' } } as never, d);
    expect(opened).toEqual([]);
    const text = plain(sandboxDoctorLines(r));
    expect(text).toContain('fake available · credentials none required · region not pinned');
    expect(text).toContain('orphans:     no ledger yet');
    expect(text).toContain('dev provider active');
  });

  it('reports region support, rows by state, dry-run orphans and lost goal workspaces', async () => {
    const { d } = deps({ ledger: true, lostGoal: true });
    const r = await checkSandbox(
      { executionSandbox: { provider: 'fake', region: 'eu-west-1' } } as never,
      d,
    );
    expect(r.rowsByState).toEqual({ lost: 1 });
    expect(r.lostGoals).toBe(1);
    expect(r.orphans).toBe(0);
    const text = plain(sandboxDoctorLines(r));
    expect(text).toContain('region eu-west-1: NOT supported');
    expect(text).toContain('1 goal workspace(s) lost');
    expect(text).not.toContain('dev provider active');
  });

  it('flags an unregistered provider and an unavailable one', async () => {
    const { d } = deps({ available: false });
    const r = await checkSandbox(
      { executionSandbox: { provider: 'fake', for: { coder: 'e2b' } } } as never,
      d,
    );
    const text = plain(sandboxDoctorLines(r));
    expect(text).toContain('fake unavailable');
    expect(text).toContain('e2b is not registered');
  });
});
