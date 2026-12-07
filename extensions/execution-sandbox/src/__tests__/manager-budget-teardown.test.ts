import { describe, expect, it } from 'vitest';
import { SandboxBudgetError } from '../errors';
import { SandboxLifecycleManager } from '../manager';
import { collectExec, createFakeSandboxProvider, createMemoryLedger } from '../testing';
import { BASE_SPEC, clock, gated } from './manager-helpers';

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const KEY = 'goal:g1';
const price = (_p: string, u: { seconds: number }) => u.seconds * 0.001;

function build(over: { mode?: 'memory' | 'none'; cap?: () => number; watchMs?: number } = {}) {
  const c = clock();
  const fake = createFakeSandboxProvider({ mode: over.mode ?? 'memory', clock: c.fn });
  const g = gated(fake);
  const ledger = createMemoryLedger();
  const manager = new SandboxLifecycleManager({
    provider: g.provider,
    ledger,
    spec: BASE_SPEC,
    processHolder: 'p',
    clock: c.fn,
    price,
    ...(over.cap ? { policy: () => ({ maxCostUsd: over.cap?.() }) } : { maxCostUsd: 0.01 }),
    ...(over.watchMs !== undefined ? { budgetWatchMs: over.watchMs } : {}),
  });
  return { c, fake, g, ledger, manager };
}

const execCalls = (fake: { calls: Array<{ method: string }> }) =>
  fake.calls.filter((x) => x.method === 'exec').length;

/** Task 2.4b fix S4: teardown, destroy on a failed budget hibernate, the timer, a raised cap. */
describe('SandboxLifecycleManager budget cap: teardown and cleanup', () => {
  it('a teardown exec runs at the cap while an ordinary exec is refused', async () => {
    const { c, fake, g, manager } = build();
    const long = await manager.exec(KEY, 'relay', { env: {} });
    const longDone = collectExec(long.chunks);
    await settle();
    c.now += 20_000;
    await expect(manager.exec(KEY, 'inbox write', { env: {} })).rejects.toBeInstanceOf(
      SandboxBudgetError,
    );
    const cleanup = await manager.exec(KEY, 'true', { env: {} }, { teardown: true });
    g.release();
    const out = await collectExec(cleanup.chunks);
    await longDone;
    expect(out.code).toBe(0);
    expect(execCalls(fake)).toBe(2); // the relay and the cleanup; the refused write never reached the provider
  });

  it('a teardown exec never wakes a box that is not running', async () => {
    const { c, g, ledger, manager } = build();
    g.release();
    await collectExec((await manager.exec(KEY, 'one', { env: {} })).chunks);
    await manager.hibernate(KEY, 'test');
    expect(ledger.getByKey(KEY)?.state).toBe('hibernated');
    c.now += 20_000;
    await expect(manager.exec(KEY, 'kill', { env: {} }, { teardown: true })).rejects.toThrow(
      /not running/,
    );
    expect(ledger.getByKey(KEY)?.state).toBe('hibernated');
  });

  it('destroys the box when the budget hibernate returns false', async () => {
    const { c, g, ledger, manager } = build({ mode: 'none' });
    g.release();
    await collectExec((await manager.exec(KEY, 'one', { env: {} })).chunks);
    c.now += 20_000;
    await expect(manager.exec(KEY, 'two', { env: {} })).rejects.toBeInstanceOf(SandboxBudgetError);
    expect(ledger.getByKey(KEY)?.state).toBe('destroyed');
  });

  it('the timer queues the hibernate for a long exec past the cap with no other exec', async () => {
    const { c, g, ledger, manager } = build({ watchMs: 20 });
    const long = await manager.exec(KEY, 'relay', { env: {} });
    const longDone = collectExec(long.chunks);
    await settle();
    c.now += 20_000;
    await settle(80); // a tick sees the box over the cap with an exec in flight
    expect(ledger.getByKey(KEY)?.state).toBe('running');
    g.release();
    await longDone;
    for (let i = 0; i < 50 && ledger.getByKey(KEY)?.state !== 'hibernated'; i++) await settle(10);
    expect(ledger.getByKey(KEY)?.state).toBe('hibernated');
  });

  it('drops a queued budget hibernate when the cap was raised before it ran', async () => {
    let cap = 0.01;
    const { c, g, ledger, manager } = build({ cap: () => cap });
    const long = await manager.exec(KEY, 'relay', { env: {} });
    const longDone = collectExec(long.chunks);
    await settle();
    c.now += 20_000;
    await expect(manager.exec(KEY, 'write', { env: {} })).rejects.toBeInstanceOf(
      SandboxBudgetError,
    );
    cap = 100; // the owner raised the cap while the hibernate waited for the lane
    g.release();
    await longDone;
    await settle(100);
    expect(ledger.getByKey(KEY)?.state).toBe('running');
  });
});
