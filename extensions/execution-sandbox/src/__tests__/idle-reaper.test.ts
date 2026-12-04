import { describe, expect, it } from 'vitest';
import { SandboxIdleReaper } from '../idle-reaper';
import { collectExec } from '../testing';
import { gated, setup } from './manager-helpers';

const MIN = 60_000;
/** The resolved default (`SANDBOX_DEFAULTS.idleMinutes`, packages/config). */
const policy = () => ({ idleMinutes: 5 });

describe('SandboxIdleReaper (plan 08 D9: idleMinutes default 5)', () => {
  it('idle 4:59 stays; idle 5:00 hibernates', async () => {
    const { c, manager, ledger } = setup();
    const reaper = new SandboxIdleReaper({ manager, clock: c.fn, policy });
    await manager.ensureRunning('goal:g1');
    c.now += 4 * MIN + 59_000;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
    c.now += 1_000;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
  });

  it('a newer exec resets the idle streak', async () => {
    const { c, manager, ledger } = setup();
    const reaper = new SandboxIdleReaper({ manager, clock: c.fn, policy });
    await collectExec((await manager.exec('goal:g1', 'echo a', { env: {} })).chunks);
    c.now += 3 * MIN;
    await reaper.sample();
    await collectExec((await manager.exec('goal:g1', 'echo b', { env: {} })).chunks);
    c.now += 3 * MIN;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
    c.now += 2 * MIN;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
  });

  it('an in-flight exec is never idle', async () => {
    const s = setup();
    const g = gated(s.fake);
    const { SandboxLifecycleManager } = await import('../manager');
    const manager = new SandboxLifecycleManager({
      provider: g.provider,
      ledger: s.ledger,
      spec: {
        template: 't',
        cpu: 1,
        memoryMb: 512,
        egress: { mode: 'block', honoured: true },
        backstopIdleMs: 1,
      },
      processHolder: 'p',
      clock: s.c.fn,
    });
    const reaper = new SandboxIdleReaper({ manager, clock: s.c.fn, policy });
    const r = await manager.exec('goal:g1', 'echo a', { env: {} });
    const drain = collectExec(r.chunks);
    s.c.now += 30 * MIN;
    await reaper.sample();
    s.c.now += 30 * MIN;
    await reaper.sample();
    expect(s.ledger.getByKey('goal:g1')?.state).toBe('running');
    g.release();
    await drain;
  });

  it('a pinned workspace is never hibernated', async () => {
    const { c, manager, ledger } = setup();
    const reaper = new SandboxIdleReaper({ manager, clock: c.fn, policy });
    await manager.ensureRunning('goal:g1');
    manager.setPinned('goal:g1', true);
    c.now += 60 * MIN;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
  });

  it('a throwing sample counts as not idle (fail-awake)', async () => {
    const { c, manager, ledger } = setup();
    const reaper = new SandboxIdleReaper({
      manager,
      clock: c.fn,
      policy,
      isBusy: () => {
        throw new Error('probe broke');
      },
    });
    await manager.ensureRunning('goal:g1');
    c.now += 60 * MIN;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
  });

  it('reads idleMinutes through a policy getter on every sample (S15 live key)', async () => {
    const { c, manager, ledger } = setup();
    let idleMinutes = 30;
    const reaper = new SandboxIdleReaper({ manager, clock: c.fn, policy: () => ({ idleMinutes }) });
    await manager.ensureRunning('goal:g1');
    c.now += 10 * MIN;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
    idleMinutes = 5;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
  });

  it('uses the resolved idleMinutes as given (the config parser owns the 2-120 clamp)', async () => {
    const { c, manager, ledger } = setup();
    const reaper = new SandboxIdleReaper({
      manager,
      clock: c.fn,
      policy: () => ({ idleMinutes: 2 }),
    });
    await manager.ensureRunning('goal:g1');
    c.now += MIN;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');
    c.now += MIN;
    await reaper.sample();
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
  });
});
