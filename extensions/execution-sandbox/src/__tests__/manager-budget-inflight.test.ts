import { describe, expect, it } from 'vitest';
import { SandboxBudgetError } from '../errors';
import { SandboxLifecycleManager } from '../manager';
import { collectExec, createFakeSandboxProvider, createMemoryLedger } from '../testing';
import { BASE_SPEC, clock, gated } from './manager-helpers';

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/**
 * 2.4b deadlock: a long relay exec holds a lane; past `maxCostUsd` the next (short) exec used to
 * await `hibernate`, which awaits the lane to drain, which the long exec only does once that short
 * exec's write lands. Enforcer: the cost-cap branch of `SandboxLifecycleManager.exec`.
 */
describe('SandboxLifecycleManager — budget hibernate with an exec in flight', () => {
  it('refuses at the cap without waiting for the long exec, then hibernates once it ends', async () => {
    const c = clock();
    const fake = createFakeSandboxProvider({ mode: 'memory', clock: c.fn });
    const g = gated(fake);
    const ledger = createMemoryLedger();
    const manager = new SandboxLifecycleManager({
      provider: g.provider,
      ledger,
      spec: BASE_SPEC,
      processHolder: 'p',
      clock: c.fn,
      maxCostUsd: 0.01,
      price: (_p, u) => u.seconds * 0.001,
    });
    // The long exec: parked on the provider gate, so its lane stays held.
    const long = await manager.exec('goal:g1', 'relay', { env: {} });
    const longDone = collectExec(long.chunks);
    await settle();
    c.now += 20_000;

    const outcome = await Promise.race([
      manager.exec('goal:g1', 'inbox write', { env: {} }).then(
        () => 'ran',
        (e: unknown) => (e instanceof SandboxBudgetError ? 'refused' : 'other'),
      ),
      settle(500).then(() => 'deadlock'),
    ]);
    expect(outcome).toBe('refused');
    // The box is not hibernated under the running exec.
    expect(ledger.getByKey('goal:g1')?.state).toBe('running');

    g.release();
    await longDone;
    // The hibernate the cap asked for runs as soon as the lane drains.
    for (let i = 0; i < 50 && ledger.getByKey('goal:g1')?.state !== 'hibernated'; i++) {
      await settle(10);
    }
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
  });
});
