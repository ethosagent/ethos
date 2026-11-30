import { describe, expect, it } from 'vitest';
import { SandboxWorkspaceLostError } from '../errors';
import { RECREATED_LOST_NOTE, RECREATED_NO_HIBERNATE_NOTE } from '../restore-note';
import { collectExec } from '../testing';
import { lifecycleCalls, setup } from './manager-helpers';

describe('SandboxLifecycleManager — lost workspaces', () => {
  it('restore of a vanished goal box → lost, onLost, workspace_lost, never recreated empty', async () => {
    const { fake, manager, ledger, lost } = setup();
    const h = await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'parked');
    fake.control.vanish(h.providerId);
    const err = await manager.ensureRunning('goal:g1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxWorkspaceLostError);
    expect((err as SandboxWorkspaceLostError).code).toBe('workspace_lost');
    expect(ledger.getByKey('goal:g1')?.state).toBe('lost');
    expect(lost).toEqual([['goal:g1', 'not_found']]);
    await expect(manager.ensureRunning('goal:g1')).rejects.toBeInstanceOf(
      SandboxWorkspaceLostError,
    );
    expect(lifecycleCalls(fake).filter((x) => x.method === 'create')).toHaveLength(1);
    expect(lost).toHaveLength(1);
  });

  it('a vanished session box is recreated, and the next result says so once', async () => {
    const { fake, manager } = setup();
    const h = await manager.ensureRunning('session:s1');
    await manager.hibernate('session:s1', 'idle');
    fake.control.vanish(h.providerId);
    const { note, chunks } = await manager.exec('session:s1', 'echo hi', { env: {} });
    expect(note).toBe(RECREATED_LOST_NOTE);
    expect((await collectExec(chunks)).stdout).toBe('hi\n');
    expect((await manager.exec('session:s1', 'echo again', { env: {} })).note).toBeUndefined();
  });

  it('snapshot_expired on restore → lost for a goal key', async () => {
    const { manager, ledger, lost } = setup({
      mode: 'filesystem',
      faults: { snapshotExpired: true },
    });
    await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'parked');
    await expect(manager.ensureRunning('goal:g1')).rejects.toBeInstanceOf(
      SandboxWorkspaceLostError,
    );
    expect(ledger.getByKey('goal:g1')?.state).toBe('lost');
    expect(lost).toEqual([['goal:g1', 'snapshot_expired']]);
  });

  it('a recorded snapshot expiry in the past → lost without a restore call', async () => {
    const { c, fake, manager, ledger } = setup({ mode: 'filesystem' });
    await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'parked');
    ledger.patch('goal:g1', { snapshotExpiresAt: c.now + 1 });
    c.now += 10;
    await expect(manager.ensureRunning('goal:g1')).rejects.toBeInstanceOf(
      SandboxWorkspaceLostError,
    );
    expect(fake.calls.some((x) => x.method === 'restore')).toBe(false);
  });
});

describe("SandboxLifecycleManager — a provider with hibernate: 'none'", () => {
  it('never hibernates on idle; hibernateAll skips it', async () => {
    const { fake, manager, ledger } = setup({ mode: 'none' });
    await manager.ensureRunning('goal:g1');
    expect(await manager.hibernate('goal:g1', 'idle')).toBe(false);
    const all = await manager.hibernateAll('host-suspend');
    expect(all).toEqual({ hibernated: [], pending: [] });
    expect(fake.calls.some((x) => x.method === 'hibernate')).toBe(false);
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
  });

  it('a goal key whose box is gone after a restart is lost, with onLost', async () => {
    const { fake, manager, ledger, lost } = setup({ mode: 'none' });
    const h = await manager.ensureRunning('goal:g1');
    fake.control.vanish(h.providerId);
    // A fresh process: nothing verified in memory yet.
    const { SandboxLifecycleManager } = await import('../manager');
    const next = new SandboxLifecycleManager({
      provider: fake,
      ledger,
      spec: {
        template: 'base',
        cpu: 2,
        memoryMb: 4096,
        egress: { mode: 'block', honoured: true },
        backstopIdleMs: 1,
      },
      processHolder: 'process:1:boot',
      onLost: (k, r) => lost.push([k, r]),
    });
    await expect(next.ensureRunning('goal:g1')).rejects.toBeInstanceOf(SandboxWorkspaceLostError);
    expect(lost).toEqual([['goal:g1', 'gone']]);
    expect(fake.calls.filter((x) => x.method === 'create')).toHaveLength(1);
  });

  it('a session key whose box is gone is recreated empty with the no-hibernate note', async () => {
    const { fake, manager } = setup({ mode: 'none' });
    await manager
      .exec('session:s1', 'echo keep > a.txt', { env: {} })
      .then((r) => collectExec(r.chunks));
    const h = await manager.ensureRunning('session:s1');
    fake.control.vanish(h.providerId);
    const first = await manager.exec('session:s1', 'cat a.txt', { env: {} });
    // The in-process box was verified; the exec finds it gone and marks it lost…
    await expect(collectExec(first.chunks)).rejects.toMatchObject({ code: 'not_found' });
    // …and the next exec recreates it and says so.
    const second = await manager.exec('session:s1', 'cat a.txt', { env: {} });
    expect(second.note).toBe(RECREATED_NO_HIBERNATE_NOTE);
    expect((await collectExec(second.chunks)).code).toBe(1);
  });
});
