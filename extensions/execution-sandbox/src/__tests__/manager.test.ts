import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { SandboxBudgetError, SandboxHolderError } from '../errors';
import { workspaceHash } from '../hash';
import { SandboxLifecycleManager } from '../manager';
import { FILESYSTEM_RESTORE_NOTE } from '../restore-note';
import { collectExec, createFakeSandboxProvider, createMemoryLedger } from '../testing';
import { BASE_SPEC, clock, gated, lifecycleCalls, setup } from './manager-helpers';

const run = async (
  m: SandboxLifecycleManager,
  key: string,
  cmd: string,
  env = {},
  secret = false,
) => {
  const { note, chunks } = await m.exec(key, cmd, { env }, { secretBearing: secret });
  return { note, ...(await collectExec(chunks)) };
};

describe('SandboxLifecycleManager — create and reuse', () => {
  it('first ensureRunning creates; the second returns the same handle with no provider call', async () => {
    const { fake, manager, ledger } = setup();
    const a = await manager.ensureRunning('goal:g1');
    const before = fake.calls.length;
    const b = await manager.ensureRunning('goal:g1');
    expect(b).toEqual(a);
    expect(fake.calls.length).toBe(before);
    expect(ledger.getByKey('goal:g1')).toMatchObject({
      state: 'running',
      providerSandboxId: a.providerId,
    });
  });

  it('tags every box with the deployment and a hash of the key, never the key itself', async () => {
    const { fake, manager, ledger } = setup();
    await manager.ensureRunning('goal:g1');
    const spec = fake.calls.find((c) => c.method === 'create')?.args[0] as {
      tags: Record<string, string>;
    };
    expect(spec.tags['ethos.deployment']).toBe(ledger.deploymentId());
    expect(spec.tags['ethos.workspace']).toBe(workspaceHash('goal:g1'));
    expect(spec.tags['ethos.workspace']).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(spec)).not.toContain('"ethos.workspace":"goal:g1"');
  });

  it('a new manager over the same ledger and provider keeps the providerId (restart)', async () => {
    const c = clock();
    const fake = createFakeSandboxProvider({ mode: 'memory', clock: c.fn });
    const ledger = createMemoryLedger();
    const opts = {
      provider: fake,
      ledger,
      spec: BASE_SPEC,
      processHolder: 'process:1:a',
      clock: c.fn,
    };
    const first = await new SandboxLifecycleManager(opts).ensureRunning('goal:g1');
    const second = await new SandboxLifecycleManager({
      ...opts,
      processHolder: 'process:2:b',
    }).ensureRunning('goal:g1', 'process:1:a');
    expect(second.providerId).toBe(first.providerId);
    expect(lifecycleCalls(fake).filter((x) => x.method === 'create')).toHaveLength(1);
  });
});

describe('SandboxLifecycleManager — hibernate and restore', () => {
  it('hibernate waits for an in-flight exec; an exec started meanwhile restores once', async () => {
    const c = clock();
    const fake = createFakeSandboxProvider({ mode: 'memory', clock: c.fn });
    const g = gated(fake);
    const manager = new SandboxLifecycleManager({
      provider: g.provider,
      ledger: createMemoryLedger(),
      spec: BASE_SPEC,
      processHolder: 'p',
      clock: c.fn,
    });
    const first = await manager.exec('goal:g1', 'echo one', { env: {} });
    const drained = collectExec(first.chunks);
    await new Promise((r) => setTimeout(r, 5));
    const hib = manager.hibernate('goal:g1', 'test');
    await new Promise((r) => setTimeout(r, 5));
    expect(fake.calls.some((x) => x.method === 'hibernate')).toBe(false);
    const second = manager.exec('goal:g1', 'echo two', { env: {} });
    g.release();
    expect((await drained).stdout).toBe('one\n');
    expect(await hib).toBe(true);
    expect((await collectExec((await second).chunks)).stdout).toBe('two\n');
    expect(lifecycleCalls(fake).map((x) => x.method)).toEqual(['create', 'hibernate', 'restore']);
  });

  it('two concurrent ensureRunning on a hibernated key → exactly one restore', async () => {
    const { fake, manager } = setup();
    await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'test');
    await Promise.all([manager.ensureRunning('goal:g1'), manager.ensureRunning('goal:g1')]);
    expect(lifecycleCalls(fake).filter((x) => x.method === 'restore')).toHaveLength(1);
  });

  it('holder CAS: a superseded run cannot hibernate and makes no provider call', async () => {
    const { c, fake, manager } = setup({}, { holderStaleMs: 30_000 });
    await manager.ensureRunning('goal:g1', 'run:A');
    c.now += 31_000;
    await manager.ensureRunning('goal:g1', 'run:B');
    expect(await manager.hibernate('goal:g1', 'parked', 'run:A')).toBe(false);
    expect(fake.calls.some((x) => x.method === 'hibernate')).toBe(false);
    await expect(manager.ensureRunning('goal:g1', 'run:A')).rejects.toBeInstanceOf(
      SandboxHolderError,
    );
  });

  it("adopt hands this process's own hold to a new lease; a foreign live holder is still refused", async () => {
    const { manager, ledger } = setup({}, { holderStaleMs: 30_000 });
    await manager.ensureRunning('goal:g1', 'run:A');
    await expect(manager.ensureRunning('goal:g1', 'run:B')).rejects.toBeInstanceOf(
      SandboxHolderError,
    );
    expect(manager.adopt('goal:g1', 'run:B')).toBe(true);
    expect(ledger.getByKey('goal:g1')?.holder).toBe('run:B');
    await manager.ensureRunning('goal:g1', 'run:B');
    await expect(manager.ensureRunning('goal:g1', 'run:A')).rejects.toBeInstanceOf(
      SandboxHolderError,
    );
    // A row this process does not hold (a foreign live holder) is never taken.
    ledger.transition('goal:g1', 'run:B', ['running'], 'running', { holder: 'other:1' });
    expect(manager.adopt('goal:g1', 'run:C')).toBe(false);
    expect(ledger.getByKey('goal:g1')?.holder).toBe('other:1');
  });

  it('a busy pause leaves the box running, records an event and does not throw', async () => {
    const { manager, ledger } = setup({ faults: { hibernateBusy: 1 } });
    await manager.ensureRunning('goal:g1');
    expect(await manager.hibernate('goal:g1', 'idle')).toBe(false);
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
    expect(
      ledger.events('goal:g1').some((e) => e.kind === 'hibernate' && !e.ok && e.detail === 'busy'),
    ).toBe(true);
    expect(await manager.hibernate('goal:g1', 'idle')).toBe(true);
  });

  it('after an exec with secrets the next hibernate is filesystem, and the note follows', async () => {
    const { fake, manager, ledger } = setup({ mode: 'memory' });
    await run(manager, 'goal:g1', 'echo hi', { TOKEN: 'secret-value-1' }, true);
    expect(ledger.getByKey('goal:g1')?.secretEpoch).toBe(1);
    await manager.hibernate('goal:g1', 'idle');
    expect(fake.calls.find((x) => x.method === 'hibernate')?.args[1]).toBe('filesystem');
    const after = await run(manager, 'goal:g1', 'echo back');
    expect(after.note).toBe(FILESYSTEM_RESTORE_NOTE);
    expect(ledger.getByKey('goal:g1')?.secretEpoch).toBe(0);
    expect((await run(manager, 'goal:g1', 'echo again')).note).toBeUndefined();
  });

  it('a memory restore carries no note', async () => {
    const { manager } = setup({ mode: 'memory' });
    await run(manager, 'goal:g1', 'echo hi');
    await manager.hibernate('goal:g1', 'idle');
    expect((await run(manager, 'goal:g1', 'echo back')).note).toBeUndefined();
  });

  it("resumeIdentity 'new' updates provider_sandbox_id in the restore CAS", async () => {
    const { manager, ledger } = setup({ mode: 'filesystem', resumeIdentity: 'new' });
    const a = await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'idle');
    const b = await manager.ensureRunning('goal:g1');
    expect(b.providerId).not.toBe(a.providerId);
    expect(ledger.getByKey('goal:g1')?.providerSandboxId).toBe(b.providerId);
  });

  it('intervals open on create and restore, close on hibernate and destroy', async () => {
    const { c, manager, ledger } = setup();
    await manager.ensureRunning('goal:g1');
    c.now += 10_000;
    await manager.hibernate('goal:g1', 'idle');
    c.now += 50_000;
    await manager.ensureRunning('goal:g1');
    c.now += 5_000;
    await manager.destroy('goal:g1', 'test');
    expect(ledger.intervals('goal:g1').map((i) => [i.cause, i.endedAt !== null])).toEqual([
      ['create', true],
      ['restore', true],
    ]);
    expect(manager.activeSeconds('goal:g1')).toBe(15);
  });
});

describe('SandboxLifecycleManager — hibernateAll', () => {
  it('hibernates every running key it holds within the budget, even if one call hangs', async () => {
    const c = clock();
    const fake = createFakeSandboxProvider({ mode: 'memory', clock: c.fn });
    const g = gated(fake);
    g.release();
    const ledger = createMemoryLedger();
    const manager = new SandboxLifecycleManager({
      provider: g.provider,
      ledger,
      spec: BASE_SPEC,
      processHolder: 'p',
      clock: c.fn,
    });
    const keys = ['goal:a', 'goal:b', 'goal:c', 'goal:d', 'goal:e', 'goal:f'];
    const handles = await Promise.all(keys.map((k) => manager.ensureRunning(k)));
    g.hang.add(handles[2]?.providerId ?? '');
    const t0 = Date.now();
    const res = await manager.hibernateAll('host-suspend', 100);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(res.pending).toEqual(['goal:c']);
    expect(res.hibernated.sort()).toEqual(keys.filter((k) => k !== 'goal:c'));
  });
});

describe('SandboxLifecycleManager — refusals', () => {
  it('stdin is refused before any provider call when capabilities.stdin is false', async () => {
    const { fake, manager } = setup({ stdin: false });
    const err = await manager
      .exec('goal:g1', 'cat', { env: {}, stdin: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(err).toMatchObject({ code: 'unsupported' });
    expect(fake.calls).toEqual([]);
  });

  it('S12: past maxCostUsd the box is hibernated and further execs refused', async () => {
    const { c, fake, manager, ledger } = setup(
      {},
      { maxCostUsd: 0.01, price: (_p, u) => u.seconds * 0.001 },
    );
    await run(manager, 'goal:g1', 'echo hi');
    c.now += 20_000;
    const err = await manager.exec('goal:g1', 'echo no', { env: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxBudgetError);
    expect((err as SandboxBudgetError).capUsd).toBe(0.01);
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
    expect(fake.calls.filter((x) => x.method === 'exec')).toHaveLength(1);
  });

  it('workspaceCostUsd prices each interval at its own shape', async () => {
    const { c, manager } = setup(
      {},
      { price: (p, u) => (p === 'fake' ? u.vcpu * u.memGiB * u.seconds : 0) },
    );
    await manager.ensureRunning('goal:g1');
    c.now += 1_000;
    expect(manager.workspaceCostUsd('goal:g1')).toBe(2 * 4 * 1);
  });
});

describe('SandboxLifecycleManager — release and destroy', () => {
  it("release(key, 'destroy') destroys; release(key, 'hibernate') parks", async () => {
    const { fake, manager, ledger } = setup();
    await manager.ensureRunning('eval:r1:c1');
    await manager.ensureRunning('eval:r1:c2');
    await manager.release('eval:r1:c1', 'destroy');
    await manager.release('eval:r1:c2', 'hibernate');
    expect(ledger.getByKey('eval:r1:c1')?.state).toBe('destroyed');
    expect(ledger.getByKey('eval:r1:c2')?.state).toBe('hibernated');
    expect(fake.control.boxIds()).toHaveLength(1);
  });

  it('a destroyed key recreates fresh on the next ensureRunning', async () => {
    const { manager, ledger } = setup();
    const a = await manager.ensureRunning('session:s1');
    await manager.destroy('session:s1', 'cli');
    const b = await manager.ensureRunning('session:s1');
    expect(b.providerId).not.toBe(a.providerId);
    expect(ledger.getByKey('session:s1')?.state).toBe('running');
  });
});
