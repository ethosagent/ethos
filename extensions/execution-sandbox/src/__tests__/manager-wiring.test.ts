// Plan 08 Task 0.11 — what wiring needs from the manager: one ledger shared by
// several providers (each manager sees only its own rows), live policy keys
// read through a getter (S15), the egress plan of the exec that creates a box
// (D15, per personality) and a transition flag for the busy source (0.13).
import type { EgressPlan } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { SandboxLifecycleManager } from '../manager';
import { collectExec, createFakeSandboxProvider, createMemoryLedger } from '../testing';
import { BASE_SPEC, gated, setup } from './manager-helpers';

describe('SandboxLifecycleManager — one ledger, several providers', () => {
  it('rows, hibernateAll and dueForDestroy see only this provider', async () => {
    const ledger = createMemoryLedger();
    const a = setup({ name: 'fake' }, { ledger });
    const b = setup({ name: 'other' }, { ledger });
    await a.manager.ensureRunning('session:a');
    await b.manager.ensureRunning('session:b');
    a.manager.setRetainUntil('session:a', 1);
    b.manager.setRetainUntil('session:b', 1);

    expect(a.manager.rows().map((r) => r.workspaceKey)).toEqual(['session:a']);
    expect(b.manager.rows().map((r) => r.workspaceKey)).toEqual(['session:b']);
    expect(a.manager.dueForDestroy(10).map((r) => r.workspaceKey)).toEqual(['session:a']);

    const { hibernated } = await a.manager.hibernateAll('dispose');
    expect(hibernated).toEqual(['session:a']);
    expect(b.fake.calls.filter((c) => c.method === 'hibernate')).toHaveLength(0);
  });

  it('refuses a key whose row belongs to another provider, with no provider call', async () => {
    const ledger = createMemoryLedger();
    const a = setup({ name: 'fake' }, { ledger });
    const b = setup({ name: 'other' }, { ledger });
    await a.manager.ensureRunning('goal:g1');
    const before = b.fake.calls.length;
    await expect(b.manager.ensureRunning('goal:g1')).rejects.toThrow(/belongs to provider fake/);
    await expect(b.manager.hibernate('goal:g1', 'idle')).rejects.toThrow(/belongs to provider/);
    await expect(b.manager.destroy('goal:g1', 'cli')).rejects.toThrow(/belongs to provider/);
    expect(b.manager.row('goal:g1')).toBeNull();
    expect(b.fake.calls.length).toBe(before);
    expect(a.manager.row('goal:g1')?.state).toBe('running');
  });
});

describe('SandboxLifecycleManager — live policy (S15)', () => {
  it('reads maxCostUsd and the backstop through the getter on every call', async () => {
    let policy: { maxCostUsd?: number; backstopIdleMs?: number } = { backstopIdleMs: 120_000 };
    const s = setup({}, { policy: () => policy, price: () => 1 });
    await collectExec((await s.manager.exec('session:a', 'echo hi', { env: {} })).chunks);
    const create = s.fake.calls.find((c) => c.method === 'create');
    expect((create?.args[0] as { backstopIdleMs: number } | undefined)?.backstopIdleMs).toBe(
      120_000,
    );

    policy = { maxCostUsd: 0.5 };
    await expect(s.manager.exec('session:a', 'echo hi', { env: {} })).rejects.toThrow(
      /maxCostUsd \(\$0\.5/,
    );
  });
});

describe('SandboxLifecycleManager — egress of the creating exec (D15)', () => {
  it('creates the box with the exec context egress plan', async () => {
    const s = setup();
    const egress: EgressPlan = { mode: 'allowHosts', hosts: ['github.com'], honoured: true };
    const { chunks } = await s.manager.exec('session:a', 'echo hi', { env: {} }, { egress });
    await collectExec(chunks);
    const create = s.fake.calls.find((c) => c.method === 'create');
    expect((create?.args[0] as { egress: EgressPlan } | undefined)?.egress).toEqual(egress);
  });

  it('falls back to the spec egress when the context carries none', async () => {
    const s = setup();
    await collectExec((await s.manager.exec('session:a', 'echo hi', { env: {} })).chunks);
    const create = s.fake.calls.find((c) => c.method === 'create');
    expect((create?.args[0] as { egress: EgressPlan } | undefined)?.egress).toEqual(
      BASE_SPEC.egress,
    );
  });
});

describe('SandboxLifecycleManager — transitioning', () => {
  it('is true only while a lifecycle step is in flight', async () => {
    const inner = createFakeSandboxProvider({ mode: 'memory' });
    const g = gated(inner);
    const manager = new SandboxLifecycleManager({
      provider: g.provider,
      ledger: createMemoryLedger(),
      spec: BASE_SPEC,
      processHolder: 'process:1:boot',
    });
    expect(manager.transitioning()).toBe(false);
    await manager.ensureRunning('session:a');
    expect(manager.transitioning()).toBe(false);
    g.hang.add(manager.row('session:a')?.providerSandboxId ?? '');
    void manager.hibernate('session:a', 'idle');
    await new Promise((r) => setTimeout(r, 0));
    expect(manager.transitioning()).toBe(true);
  });
});

describe('SandboxLifecycleManager — a park releases the holder', () => {
  it('a new process (new holder) resumes a box the old one hibernated, same providerId', async () => {
    const ledger = createMemoryLedger();
    const fake = createFakeSandboxProvider({ mode: 'filesystem' });
    const mk = (holder: string) =>
      new SandboxLifecycleManager({
        provider: fake,
        ledger,
        spec: BASE_SPEC,
        processHolder: holder,
      });
    const a = mk('process:1:a');
    await collectExec((await a.exec('goal:g1', 'echo hi > a.txt', { env: {} })).chunks);
    const id = a.row('goal:g1')?.providerSandboxId;
    await a.hibernateAll('dispose');
    expect(a.row('goal:g1')?.holder).toBeNull();

    const b = mk('process:2:b');
    const out = await collectExec((await b.exec('goal:g1', 'cat a.txt', { env: {} })).chunks);
    expect(out.stdout).toContain('hi');
    expect(b.row('goal:g1')?.providerSandboxId).toBe(id);
  });
});

describe('SandboxLifecycleManager — exec writes (no behaviour change)', () => {
  it('a held, verified, running key skips claim, and one exec writes lastExecAt once', async () => {
    const ledger = createMemoryLedger();
    const calls: string[] = [];
    const spy = new Proxy(ledger, {
      get(t, k: keyof typeof ledger) {
        const v = t[k];
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          if (k === 'claim' || k === 'patch') calls.push(`${k}:${JSON.stringify(args[1])}`);
          return (v as (...a: unknown[]) => unknown).apply(t, args);
        };
      },
    });
    const s = setup({}, { ledger: spy });
    await collectExec((await s.manager.exec('session:a', 'echo 1', { env: {} })).chunks);
    calls.length = 0;
    s.c.now += 5;
    await collectExec((await s.manager.exec('session:a', 'echo 2', { env: {} })).chunks);
    expect(calls).toEqual([`patch:{"lastExecAt":${s.c.now}}`]);
    expect(ledger.getByKey('session:a')?.lastExecAt).toBe(s.c.now);
  });
});
