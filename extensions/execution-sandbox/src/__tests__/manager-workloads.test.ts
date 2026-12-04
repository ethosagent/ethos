// Plan 08 Tasks 1.4 and 1.6 on the manager: non-goal holders and retention (S10), recreate
// after lost per workload kind, and the `downgrade` event a silent downgrade leaves behind.
import type { SandboxProvider } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { SandboxWorkspaceLostError } from '../errors';
import { retentionFor } from '../retention';
import { collectExec } from '../testing';
import { setup } from './manager-helpers';

const HOUR = 3_600_000;

describe('SandboxLifecycleManager — non-goal workloads (Task 1.4)', () => {
  it('a session key is held by the process holder and heartbeated with it', async () => {
    const { manager, ledger, c } = setup();
    await manager.ensureRunning('session:cli:chat');
    expect(ledger.getByKey('session:cli:chat')?.holder).toBe('process:1:boot');
    c.now += 30_000;
    manager.heartbeatAll();
    expect(ledger.getByKey('session:cli:chat')?.holderHeartbeatAt).toBe(c.now);
  });

  it.each([
    ['session:s1', true],
    ['job:j1', true],
    ['goal:g1', false],
    ['eval:r1:t1', false],
  ])('recreate after lost for %s: %s', async (key, recreated) => {
    const { fake, manager } = setup();
    const h = await manager.ensureRunning(key);
    await manager.hibernate(key, 'idle');
    fake.control.vanish(h.providerId);
    const got = await manager.ensureRunning(key).then(
      () => 'recreated',
      (e: unknown) => (e instanceof SandboxWorkspaceLostError ? 'lost' : String(e)),
    );
    expect(got).toBe(recreated ? 'recreated' : 'lost');
  });

  it.each([
    ['session:s1', 'chat'],
    ['job:j1', 'jobs'],
  ] as const)(
    '%s: each exec moves retain_until to retainHours after it (S10)',
    async (key, kind) => {
      const { manager, ledger, c } = setup(
        {},
        {
          retainAfterExec: (k, at) =>
            k === key
              ? retentionFor({ kind, status: 'last-exec', retainHours: 24, at }).destroyAt
              : null,
        },
      );
      await collectExec((await manager.exec(key, 'echo a', { env: {} })).chunks);
      expect(ledger.getByKey(key)?.retainUntil).toBe(c.now + 24 * HOUR);
      c.now += 5_000;
      await collectExec((await manager.exec(key, 'echo b', { env: {} })).chunks);
      expect(ledger.getByKey(key)?.retainUntil).toBe(c.now + 24 * HOUR);
    },
  );

  it('a goal exec leaves retain_until to the goal port', async () => {
    const { manager, ledger } = setup({}, { retainAfterExec: () => null });
    await collectExec((await manager.exec('goal:g1', 'echo a', { env: {} })).chunks);
    expect(ledger.getByKey('goal:g1')?.retainUntil).toBeNull();
  });
});

describe('SandboxLifecycleManager — silent downgrades (Task 1.6)', () => {
  it('a memory hibernate the provider performed as filesystem records a downgrade', async () => {
    const { fake, ledger } = setup({ mode: 'memory' });
    const lying: SandboxProvider = {
      ...fake,
      capabilities: fake.capabilities,
      async hibernate(h) {
        const r = await fake.hibernate(h, 'filesystem');
        return { ...r, performed: 'filesystem' };
      },
    };
    const { manager } = setup({}, { provider: lying, ledger });
    await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'idle');
    const downgrades = ledger.events('goal:g1').filter((e) => e.kind === 'downgrade');
    expect(downgrades.map((e) => e.detail)).toEqual(['hibernate:memory->filesystem']);
  });

  it('a memory restore that lost the processes records a downgrade', async () => {
    const { fake, ledger } = setup({ mode: 'memory' });
    const forgetful: SandboxProvider = {
      ...fake,
      capabilities: fake.capabilities,
      async restore(h, spec) {
        const r = await fake.restore(h, spec);
        return { ...r, processesPreserved: false };
      },
    };
    const { manager } = setup({}, { provider: forgetful, ledger });
    await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'idle');
    await manager.ensureRunning('goal:g1');
    const downgrades = ledger.events('goal:g1').filter((e) => e.kind === 'downgrade');
    expect(downgrades.map((e) => e.detail)).toEqual(['restore:processes-lost']);
  });

  it('an honest filesystem hibernate is not a downgrade', async () => {
    const { manager, ledger } = setup({ mode: 'filesystem' });
    await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'idle');
    await manager.ensureRunning('goal:g1');
    expect(ledger.events('goal:g1').some((e) => e.kind === 'downgrade')).toBe(false);
  });
});
