// Plan 08 Task 0.13 — `ethos sandbox` against a memory ledger and the fake provider.
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { EthosError } from '@ethosagent/types';
import { composeSandbox } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { runSandbox, type SandboxCommandDeps } from '../sandbox';

const SECRETS = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

async function world() {
  const fake: FakeSandboxProvider = createFakeSandboxProvider({ mode: 'filesystem' });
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
  await collectExec(backend.exec('echo hi', { workspaceKey: 'goal:g1' }));
  await collectExec(backend.exec('echo hi', { workspaceKey: 'session:s1' }));
  const lines: string[] = [];
  const deps: SandboxCommandDeps = {
    openRuntime: async () => ({ rt: make(), providers: ['fake'] }),
    log: (l) => lines.push(l),
  };
  return { deps, lines, fake, ledger };
}

const run = (args: string[], deps: SandboxCommandDeps) => runSandbox(args, deps);

describe('ethos sandbox', () => {
  it('ls prints the table with active and wall minutes and $', async () => {
    const { deps, lines } = await world();
    await run(['ls'], deps);
    expect(lines[0]).toMatch(/^KEY\s+PROVIDER\s+STATE\s+REGION\s+ACTIVE MIN\s+WALL MIN\s+\$$/);
    expect(lines.slice(1).join('\n')).toContain('goal:g1');
    expect(lines.slice(1).join('\n')).toContain('session:s1');
  });

  it('ls --json has active and wall minutes and cost', async () => {
    const { deps, lines } = await world();
    await run(['ls', '--json'], deps);
    const doc = JSON.parse(lines[0] ?? '{}');
    expect(doc.workspaces).toHaveLength(2);
    expect(doc.workspaces[0]).toMatchObject({
      key: 'goal:g1',
      provider: 'fake',
      state: 'running',
      activeMinutes: expect.any(Number),
      wallMinutes: expect.any(Number),
      costUsd: 0,
    });
  });

  it('ls --json carries per-provider metrics (Task 1.6)', async () => {
    const { deps, lines } = await world();
    await run(['hibernate', 'session:s1'], deps);
    lines.length = 0;
    await run(['ls', '--json'], deps);
    const doc = JSON.parse(lines[0] ?? '{}');
    expect(doc.providers).toEqual([
      {
        provider: 'fake',
        workspaces: 2,
        restores: 0,
        restoreP50Ms: null,
        restoreP95Ms: null,
        pauseRefusals: 0,
        downgrades: 0,
        seedSnapshots: 0,
      },
    ]);
  });

  it('show prints one row; an unknown key is an EthosError', async () => {
    const { deps, lines } = await world();
    await run(['show', 'goal:g1', '--json'], deps);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ workspaceKey: 'goal:g1' });
    await expect(run(['show', 'goal:nope'], deps)).rejects.toBeInstanceOf(EthosError);
  });

  it('hibernate parks a running box through the manager', async () => {
    const { deps, fake } = await world();
    await run(['hibernate', 'session:s1'], deps);
    expect(fake.calls.filter((c) => c.method === 'hibernate')).toHaveLength(1);
  });

  it('destroy without --yes refuses and calls nothing', async () => {
    const { deps, fake } = await world();
    const err = await run(['destroy', 'session:s1'], deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    expect((err as EthosError).action).toContain('--yes');
    expect(fake.calls.filter((c) => c.method === 'destroy')).toHaveLength(0);
  });

  it('a running goal workspace refuses without --force', async () => {
    const { deps, fake } = await world();
    await expect(run(['destroy', 'goal:g1', '--yes'], deps)).rejects.toThrow(/belongs to a goal/);
    expect(fake.calls.filter((c) => c.method === 'destroy')).toHaveLength(0);
    await run(['destroy', 'goal:g1', '--yes', '--force'], deps);
    expect(fake.calls.filter((c) => c.method === 'destroy')).toHaveLength(1);
  });

  it('reap --dry-run plans without a lifecycle call', async () => {
    const { deps, lines, fake } = await world();
    const before = fake.calls.length;
    await run(['reap', '--dry-run', '--json'], deps);
    const doc = JSON.parse(lines[0] ?? '{}');
    expect(doc).toMatchObject({ dryRun: true, providers: [{ provider: 'fake' }] });
    const after = fake.calls.slice(before).map((c) => c.method);
    expect(after.every((m) => m === 'list')).toBe(true);
  });

  it('an unknown subcommand is an EthosError naming the usage', async () => {
    const { deps } = await world();
    const err = await run(['frob'], deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    expect((err as EthosError).action).toContain('ethos sandbox ls');
  });
});
