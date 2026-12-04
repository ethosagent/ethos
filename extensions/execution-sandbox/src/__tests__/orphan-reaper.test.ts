import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxOrphanReaper } from '../orphan-reaper';
import { BASE_SPEC, lifecycleCalls, setup } from './manager-helpers';

const HOUR = 3_600_000;

async function strayBox(s: ReturnType<typeof setup>, deployment: string) {
  return s.fake.create({
    workspaceKey: 'stray',
    template: 't',
    cpu: 1,
    memoryMb: 512,
    egress: BASE_SPEC.egress,
    tags: { 'ethos.deployment': deployment, 'ethos.workspace': 'x' },
    backstopIdleMs: 1,
  });
}

describe('SandboxOrphanReaper.sweep (plan 07 D16)', () => {
  it('destroys an own box with no ledger row older than the grace; keeps a younger one', async () => {
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
    const old = await strayBox(s, s.ledger.deploymentId());
    s.c.now += HOUR + 1;
    const young = await strayBox(s, s.ledger.deploymentId());
    const plan = await reaper.sweep();
    expect(plan.destroyOrphans.map((h) => h.providerId)).toEqual([old.providerId]);
    expect(s.fake.control.boxIds()).toEqual([young.providerId]);
  });

  it('never touches a box tagged for another deployment', async () => {
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
    const other = await strayBox(s, 'someone-else');
    s.c.now += 10 * HOUR;
    await reaper.sweep();
    expect(s.fake.control.boxIds()).toEqual([other.providerId]);
  });

  it('keeps a box that has a ledger row', async () => {
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
    await s.manager.ensureRunning('goal:g1');
    s.c.now += 10 * HOUR;
    const plan = await reaper.sweep();
    expect(plan.destroyOrphans).toEqual([]);
    expect(s.fake.control.boxIds()).toHaveLength(1);
  });

  it('a row whose remote box is gone becomes lost', async () => {
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
    const h = await s.manager.ensureRunning('goal:g1');
    s.fake.control.vanish(h.providerId);
    const plan = await reaper.sweep();
    expect(plan.markLost).toEqual(['goal:g1']);
    expect(s.ledger.getByKey('goal:g1')?.state).toBe('lost');
    expect(s.lost).toEqual([['goal:g1', 'gone']]);
  });

  it('hibernates a running row whose holder is stale and whose work is not active', async () => {
    const s = setup({}, { holderStaleMs: 30_000 });
    const reaper = new SandboxOrphanReaper({
      manager: s.manager,
      clock: s.c.fn,
      isActive: (k) => k === 'goal:busy',
    });
    await s.manager.ensureRunning('goal:g1', 'run:dead');
    await s.manager.ensureRunning('goal:busy', 'run:dead');
    s.c.now += 31_000;
    const plan = await reaper.sweep();
    expect(plan.hibernateStale).toEqual(['goal:g1']);
    expect(s.ledger.getByKey('goal:g1')?.state).toBe('hibernated');
    expect(s.ledger.getByKey('goal:busy')?.state).toBe('running');
  });

  it('destroys a workspace whose retain_until is due', async () => {
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
    await s.manager.ensureRunning('goal:g1');
    s.manager.setRetainUntil('goal:g1', s.c.now + 1_000);
    s.c.now += 2_000;
    const plan = await reaper.sweep();
    expect(plan.destroyRetained).toEqual(['goal:g1']);
    expect(s.ledger.getByKey('goal:g1')?.state).toBe('destroyed');
  });

  it('forgets expired seed snapshot rows through the manager', async () => {
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
    s.ledger.recordSeedSnapshot({
      provider: 'fake',
      urlHash: 'h',
      commitSha: 'c',
      snapshotRef: 'snap',
      createdAt: 0,
      expiresAt: s.c.now - 1,
    });
    const plan = await reaper.sweep();
    expect(plan.deleteSeedSnapshots.map((r) => r.snapshotRef)).toEqual(['snap']);
    expect(s.ledger.expiredSeedSnapshots(s.c.now)).toEqual([]);
  });

  describe('expired seed snapshots (plan sandbox-closeout T6)', () => {
    const expired = (s: ReturnType<typeof setup>, ref: string) =>
      s.ledger.recordSeedSnapshot({
        provider: 'fake',
        urlHash: 'h',
        commitSha: 'c',
        snapshotRef: ref,
        createdAt: 0,
        expiresAt: s.c.now - 1,
      });
    const deleteCalls = (s: ReturnType<typeof setup>) =>
      s.fake.calls.filter((c) => c.method === 'deleteSnapshot');

    it('deletes the remote image once, then forgets the row', async () => {
      const s = setup({ snapshot: true, deleteSnapshot: true });
      const ref = (await s.fake.snapshot?.(await strayBox(s, 'x'), null))?.snapshotRef ?? '';
      expired(s, ref);
      const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
      await reaper.sweep();
      expect(deleteCalls(s).map((c) => c.args[0])).toEqual([ref]);
      expect(s.fake.control.snapshotRefs()).toEqual([]);
      expect(s.ledger.expiredSeedSnapshots(s.c.now)).toEqual([]);
    });

    it('dry run makes no delete call and keeps the row', async () => {
      const s = setup({ snapshot: true, deleteSnapshot: true });
      expired(s, 'snap');
      const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
      await reaper.sweep({ dryRun: true });
      expect(deleteCalls(s)).toHaveLength(0);
      expect(s.ledger.expiredSeedSnapshots(s.c.now)).toHaveLength(1);
    });

    it('a provider without deleteSnapshot still forgets the row, with no throw', async () => {
      const s = setup({ snapshot: true });
      expired(s, 'snap');
      const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
      await expect(reaper.sweep()).resolves.toBeDefined();
      expect(s.ledger.expiredSeedSnapshots(s.c.now)).toEqual([]);
    });

    it('a delete the provider refuses keeps the row for the next sweep', async () => {
      const s = setup({ snapshot: true, deleteSnapshot: true });
      expired(s, 'snap');
      s.fake.deleteSnapshot = async () => {
        throw new Error('vendor down');
      };
      const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
      await reaper.sweep();
      expect(s.ledger.expiredSeedSnapshots(s.c.now)).toHaveLength(1);
    });
  });

  it('dryRun returns the plan and makes no lifecycle call and no ledger write', async () => {
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, clock: s.c.fn });
    await strayBox(s, s.ledger.deploymentId());
    const h = await s.manager.ensureRunning('goal:g1');
    s.manager.setRetainUntil('goal:g1', s.c.now);
    await s.manager.ensureRunning('goal:g2');
    s.fake.control.vanish(h.providerId);
    s.c.now += 2 * HOUR;
    const before = lifecycleCalls(s.fake).length;
    const plan = await reaper.sweep({ dryRun: true });
    expect(plan.destroyOrphans).toHaveLength(1);
    expect(plan.markLost).toEqual(['goal:g1']);
    expect(lifecycleCalls(s.fake).length).toBe(before);
    expect(s.ledger.getByKey('goal:g1')?.state).toBe('running');
    // The only provider call a dry run makes is the read-only `list`.
    expect(s.fake.calls.slice(-1)[0]?.method).toBe('list');
  });
});

describe('SandboxOrphanReaper.start', () => {
  afterEach(() => vi.useRealTimers());

  it('delays the first sweep by firstSweepMs, then sweeps on the interval', async () => {
    vi.useFakeTimers();
    const s = setup();
    const reaper = new SandboxOrphanReaper({ manager: s.manager, firstSweepMs: 30_000 });
    const sweep = vi.spyOn(reaper, 'sweep').mockResolvedValue({} as never);
    reaper.start();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    reaper.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});
