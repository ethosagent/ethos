// Plan 08 Task 1.5.4 — the shared operator service (sandbox-admin.ts) over a memory ledger and
// the fake provider: the refusals both surfaces apply, the operator's inspect rules, the edge
// scrub, and the runtime's activity subscription covering a manager built after it.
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
import { describe, expect, it } from 'vitest';
import { composeSandbox } from '../compose-sandbox';
import {
  activityTail,
  destroyWorkspace,
  hibernateWorkspace,
  inspectWorkspace,
  listWorkspaces,
  reapPlans,
  sandboxHealth,
  showWorkspace,
} from '../sandbox-admin';

const TOKEN = 'tok_bound_value_0123456789abcdef';
const secrets: SecretsResolver = {
  get: async (ref) => (ref === 'vault/tok' ? TOKEN : null),
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => [],
};

async function world(opts: { env?: Record<string, string> } = {}) {
  const fake: FakeSandboxProvider = createFakeSandboxProvider({ mode: 'filesystem' });
  const ledger = createMemoryLedger();
  const registry = new DefaultSandboxProviderRegistry();
  registry.register('fake', () => fake);
  const rt = composeSandbox({
    sandbox: { provider: 'fake', ...(opts.env ? { env: opts.env } : {}) },
    registry,
    dataDir: '/s',
    storage: new InMemoryStorage(),
    secrets,
    logger: noopLogger,
    ledger,
    startReapers: false,
  });
  return { rt, fake, ledger };
}

const calls = (fake: FakeSandboxProvider, method: string) =>
  fake.calls.filter((c) => c.method === method).length;

describe('sandbox-admin refusals (CLI and web share them)', () => {
  it('destroy without confirm is refused and makes no provider call', async () => {
    const { rt, fake } = await world();
    await collectExec((await rt.backendFor('fake')).exec('true', { workspaceKey: 'session:s1' }));
    const r = await destroyWorkspace(rt, 'session:s1', { confirm: false, force: false, by: 'web' });
    expect(r).toMatchObject({ ok: false, reason: 'confirm-required' });
    expect(calls(fake, 'destroy')).toBe(0);
  });

  it('a running goal workspace needs force; force destroys it', async () => {
    const { rt, fake } = await world();
    await collectExec((await rt.backendFor('fake')).exec('true', { workspaceKey: 'goal:g1' }));
    const no = await destroyWorkspace(rt, 'goal:g1', { confirm: true, force: false, by: 'web' });
    expect(no).toMatchObject({ ok: false, reason: 'goal-running' });
    expect(calls(fake, 'destroy')).toBe(0);
    const yes = await destroyWorkspace(rt, 'goal:g1', { confirm: true, force: true, by: 'web' });
    expect(yes).toEqual({ ok: true, key: 'goal:g1', state: 'destroyed' });
    expect(calls(fake, 'destroy')).toBe(1);
  });

  it('hibernate of a hibernated row is refused with the CLI cause text', async () => {
    const { rt } = await world();
    await collectExec((await rt.backendFor('fake')).exec('true', { workspaceKey: 'session:s1' }));
    expect(await hibernateWorkspace(rt, 'session:s1', 'web')).toMatchObject({ ok: true });
    const again = await hibernateWorkspace(rt, 'session:s1', 'web');
    expect(again).toMatchObject({ ok: false, reason: 'not-hibernated' });
    expect(again.ok === false && again.cause).toContain('state hibernated');
  });

  it('an unknown key is not-found; a row on an unregistered provider is provider-not-registered', async () => {
    const { rt, ledger } = await world();
    expect(await showWorkspace(rt, 'goal:none', 0)).toMatchObject({ reason: 'not-found' });
    ledger.insertCreating({
      workspaceKey: 'goal:m',
      provider: 'modal',
      template: 't',
      cpu: 1,
      memoryMb: 1,
      createdAt: 0,
    });
    expect(await showWorkspace(rt, 'goal:m', 0)).toMatchObject({
      reason: 'provider-not-registered',
      provider: 'modal',
    });
    // Listed, with no active minutes or cost (the provider cannot answer them here).
    expect((await listWorkspaces(rt, 60_000)).find((e) => e.key === 'goal:m')).toMatchObject({
      activeMinutes: null,
      costUsd: null,
      wallMinutes: 1,
    });
  });

  it('show carries the workload kind and the newest feed event', async () => {
    const { rt } = await world();
    await collectExec((await rt.backendFor('fake')).exec('echo hi', { workspaceKey: 'goal:g1' }));
    const r = await showWorkspace(rt, 'goal:g1', Date.now());
    expect(r.ok && r.workspace).toMatchObject({
      workspaceKey: 'goal:g1',
      key: 'goal:g1',
      workloadKind: 'goals',
      lastActivityKind: 'exec-end',
    });
  });

  it('reapPlans dry-run makes only list calls', async () => {
    const { rt, fake } = await world();
    await collectExec((await rt.backendFor('fake')).exec('true', { workspaceKey: 'goal:g1' }));
    const before = fake.calls.length;
    const plans = await reapPlans(rt, ['fake', 'not-registered'], { dryRun: true });
    expect(plans.map((p) => p.provider)).toEqual(['fake']);
    expect(fake.calls.slice(before).every((c) => c.method === 'list')).toBe(true);
  });

  it('sandboxHealth counts rows and lost goals and runs a dry-run orphan sweep', async () => {
    const { rt, ledger } = await world();
    await collectExec((await rt.backendFor('fake')).exec('true', { workspaceKey: 'goal:g1' }));
    ledger.transition('goal:g1', undefined, ['running'], 'lost');
    const r = await sandboxHealth({
      cfg: (await import('@ethosagent/config')).resolveSandbox({ provider: 'fake' }),
      devProviders: ['fake'],
      catalog: [],
      rt,
    });
    expect(r).toMatchObject({ shown: true, devProviderActive: true, lostGoals: 1, orphans: 0 });
    expect(r.rowsByState).toEqual({ lost: 1 });
    expect(r.providers[0]).toMatchObject({ name: 'fake', registered: false });
  });
});

describe('inspectWorkspace (the operator peek)', () => {
  it('refuses job: and eval: keys before any provider call', async () => {
    const { rt, fake } = await world();
    const before = fake.calls.length;
    for (const key of ['job:j1', 'eval:e1']) {
      expect(await inspectWorkspace(rt, key, { op: 'ls' }, secrets)).toMatchObject({
        status: 'refused',
      });
    }
    expect(fake.calls.length).toBe(before);
  });

  it('rejects a path outside the workspace as invalid, with no provider call', async () => {
    const { rt, fake } = await world();
    await collectExec((await rt.backendFor('fake')).exec('true', { workspaceKey: 'goal:g1' }));
    const before = fake.calls.length;
    const r = await inspectWorkspace(
      rt,
      'goal:g1',
      { op: 'cat', path: '/proc/1/environ' },
      secrets,
    );
    expect(r).toMatchObject({ status: 'invalid', field: 'path' });
    expect(fake.calls.length).toBe(before);
  });

  it('reads a running workspace, answers a hibernated one asleep without waking it', async () => {
    const { rt, fake } = await world();
    const backend = await rt.backendFor('fake');
    await collectExec(
      backend.exec('mkdir -p /workspace && echo hello > /workspace/a.txt', {
        workspaceKey: 'goal:g1',
      }),
    );
    const cat = await inspectWorkspace(
      rt,
      'goal:g1',
      { op: 'cat', path: '/workspace/a.txt' },
      secrets,
    );
    expect(cat).toMatchObject({ status: 'ok', text: 'hello\n' });
    await hibernateWorkspace(rt, 'goal:g1', 'test');
    const restores = calls(fake, 'restore');
    const asleep = await inspectWorkspace(rt, 'goal:g1', { op: 'ls' }, secrets);
    expect(asleep.status).toBe('asleep');
    expect(calls(fake, 'restore')).toBe(restores);
  });

  it('an unknown key is not-found', async () => {
    const { rt } = await world();
    expect(await inspectWorkspace(rt, 'goal:none', { op: 'ls' }, secrets)).toEqual({
      status: 'not-found',
    });
  });
});

describe('activityTail and the runtime subscription', () => {
  it('scrubs the bound secret from exec output', async () => {
    const { rt } = await world({ env: { TOK: '${secrets:vault/tok}' } });
    await collectExec((await rt.backendFor('fake')).exec('echo $TOK', { workspaceKey: 'goal:g1' }));
    const events = await activityTail(rt, 'goal:g1', 50, secrets);
    expect(events.some((e) => e.kind === 'exec-start')).toBe(true);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it('a subscription made before any manager is built still receives its events', async () => {
    const { rt } = await world();
    expect(rt.managers()).toHaveLength(0);
    const got: string[] = [];
    const off = rt.activity.subscribe('goal:g1', (e) => got.push(e.kind));
    await collectExec((await rt.backendFor('fake')).exec('echo hi', { workspaceKey: 'goal:g1' }));
    expect(got).toContain('created');
    expect(got).toContain('exec-start');
    expect(got.at(-1)).toBe('exec-end');
    off();
    expect(rt.activity.listeners('goal:g1')).toBe(0);
  });
});
