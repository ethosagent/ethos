// Plan 08 Task 0.12 (plan 07 Task 6.2) — the goal port bound to the sandbox
// runtime: prefetch restores, park hibernates, the end applies retention from
// the live policy, compute spend is reported, and a restart keeps the box.

import type { SandboxLedgerPort } from '@ethosagent/execution-sandbox';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { composeSandbox } from '../compose-sandbox';
import { createSandboxGoalPort } from '../sandbox-goal-port';
import type { SandboxPolicy, SandboxPolicySource } from '../sandbox-policy';

const SECRETS = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

function world() {
  const storage = new InMemoryStorage();
  const fake = createFakeSandboxProvider({
    mode: 'filesystem',
    egress: 'domain',
    persist: { storage, dataDir: '/s' },
  });
  return { storage, fake, ledger: createMemoryLedger() };
}

function boot(
  w: { storage: InMemoryStorage; fake: FakeSandboxProvider; ledger: SandboxLedgerPort },
  policy: Partial<SandboxPolicy> = {},
  clock?: () => number,
) {
  const registry = new DefaultSandboxProviderRegistry();
  registry.register('fake', () => w.fake);
  const src: SandboxPolicySource & { value: SandboxPolicy } = {
    value: {
      idleMinutes: 5,
      backstopExtraMinutes: 5,
      retainHours: 24,
      snapshotTtlHours: 168,
      maxCostUsd: undefined,
      activityBufferLines: 500,
      ...policy,
    },
    get() {
      return this.value;
    },
    refresh: async () => false,
  };
  const rt = composeSandbox({
    sandbox: { for: { engineer: 'fake' } },
    registry,
    dataDir: '/s',
    storage: w.storage,
    secrets: SECRETS,
    logger: noopLogger,
    ledger: w.ledger,
    policy: src,
    startReapers: false,
    ...(clock ? { clock } : {}),
  });
  return { rt, port: createSandboxGoalPort(rt), policy: src };
}

const methods = (f: FakeSandboxProvider) => f.calls.map((c) => c.method);

async function exec(rt: ReturnType<typeof boot>['rt'], cmd: string) {
  const backend = await rt.backendFor('fake');
  return collectExec(backend.exec(cmd, { workspaceKey: 'goal:g1' }));
}

describe('sandbox goal port', () => {
  it('every call is a no-op for a goal that never ran a sandboxed command', async () => {
    const w = world();
    const { port } = boot(w);
    await port.prefetch('g0', 'lease-1');
    await port.parked('g0', 'clarification');
    await port.ended('g0', 'completed');
    expect(port.computeCostUsd?.('g0')).toBe(0);
    expect(w.fake.calls).toEqual([]);
  });

  it('two attempts share one box; park hibernates; prefetch restores with the new lease', async () => {
    const w = world();
    const { rt, port } = boot(w);
    await port.prefetch('g1', 'lease-1');
    await exec(rt, 'echo hi > a.txt');
    const id = (await rt.rows())[0]?.providerSandboxId;
    expect((await exec(rt, 'cat a.txt')).stdout).toBe('hi\n');
    expect(methods(w.fake).filter((m) => m === 'create')).toHaveLength(1);

    await port.parked('g1', 'clarification');
    expect((await rt.rows())[0]?.state).toBe('hibernated');
    await port.prefetch('g1', 'lease-2');
    const row = (await rt.rows())[0];
    expect(row?.state).toBe('running');
    expect(row?.holder).toBe('lease-2');
    expect(row?.providerSandboxId).toBe(id);
  });

  it('a goal parked for approval keeps its box running (no parked call): the resumed run takes the row over', async () => {
    const w = world();
    const { rt, port } = boot(w);
    await port.prefetch('g1', 'lease-1');
    await exec(rt, 'echo plan > a.txt'); // the plan turn, under lease-1
    // awaiting_approval maps to no workspace event (`workspaceEventFor`): lease-1 still holds the row
    // while the approval materialize runs, then the resumed run's lease-2 asks for it.
    await exec(rt, 'echo approved >> a.txt');
    await port.prefetch('g1', 'lease-2'); // the resumed run
    expect((await exec(rt, 'cat a.txt')).stdout).toMatch(/approved/);
    expect((await rt.rows())[0]?.holder).toBe('lease-2');
  });

  it('a parked run releases its lease: later execs run as the process, and the next run adopts the row', async () => {
    const w = world();
    const { rt, port } = boot(w);
    await port.prefetch('g1', 'lease-1');
    await exec(rt, 'echo plan > a.txt');
    await port.parked('g1', 'clarification');
    expect(rt.holderOf('goal:g1')).toBeUndefined();
    await exec(rt, 'echo approved >> a.txt'); // restores the hibernated box as the process holder
    await port.prefetch('g1', 'lease-2'); // the resumed run
    expect((await exec(rt, 'cat a.txt')).stdout).toMatch(/approved/);
    expect((await rt.rows())[0]?.holder).toBe('lease-2');
  });

  it('restart: a new runtime on the same ledger resumes the same providerId and files', async () => {
    const w = world();
    const a = boot(w);
    await a.port.prefetch('g1', 'lease-1');
    await exec(a.rt, 'echo hi > a.txt');
    const id = (await a.rt.rows())[0]?.providerSandboxId;
    await (await a.rt.backendFor('fake')).dispose();
    await a.rt.dispose();
    expect(methods(w.fake)).not.toContain('destroy');

    const b = boot(w);
    await b.port.prefetch('g1', 'lease-2');
    // A filesystem restore owes one note on the next result (FILESYSTEM_RESTORE_NOTE).
    expect((await exec(b.rt, 'cat a.txt')).stdout).toMatch(/Workspace restored[\s\S]*\nhi\n$/);
    expect((await b.rt.rows())[0]?.providerSandboxId).toBe(id);
  });

  it('ended: completed keeps the box until retainHours; retainHours 0 destroys now', async () => {
    const w = world();
    const { rt, port, policy } = boot(w);
    await exec(rt, 'echo hi');
    await port.ended('g1', 'completed');
    const kept = (await rt.rows())[0];
    expect(kept?.state).toBe('running');
    expect(kept?.retainUntil).toBeGreaterThan(Date.now() + 23 * 3_600_000);

    policy.value = { ...policy.value, retainHours: 0 };
    await port.ended('g1', 'completed');
    expect((await rt.rows())[0]?.state).toBe('destroyed');
  });

  it('ended with keep retention releases the run lease: an exec under the process holder succeeds', async () => {
    const w = world();
    const { rt, port } = boot(w);
    await port.prefetch('g1', 'lease-1');
    await exec(rt, 'echo kept > a.txt');
    await port.ended('g1', 'completed');
    expect((await rt.rows())[0]?.state).toBe('running');
    expect((await exec(rt, 'cat a.txt')).stdout).toBe('kept\n'); // the lander's exec, not the dead run's
    expect((await rt.rows())[0]?.holder).not.toBe('lease-1');
  });

  it('exhausted hibernates now; interrupted keeps it 7x retainHours', async () => {
    const w = world();
    const { rt, port } = boot(w);
    await exec(rt, 'echo hi');
    await port.ended('g1', 'exhausted');
    expect((await rt.rows())[0]?.state).toBe('hibernated');
    await port.interrupted('g1');
    expect((await rt.rows())[0]?.retainUntil).toBeGreaterThan(Date.now() + 167 * 3_600_000);
  });

  it('reports the workspace compute spend', async () => {
    const w = world();
    const { rt, port } = boot(w);
    await exec(rt, 'echo hi');
    expect(port.computeCostUsd?.('g1')).toBe(0); // fake: basis local, $0
    expect(port.computeCostUsd?.('nope')).toBe(0);
  });

  it('reports the workspace active seconds (0 for an unknown goal)', async () => {
    const w = world();
    let now = Date.now();
    const { rt, port } = boot(w, {}, () => now);
    await exec(rt, 'echo hi');
    now += 90_000; // the box stays running 90 s on the fake clock
    expect(port.activeSeconds?.('g1')).toBeGreaterThanOrEqual(90);
    expect(port.activeSeconds?.('nope')).toBe(0);
  });
});
