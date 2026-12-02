// One image lookup per restore or seed create (plan: sandbox-closeout T2). The adapter no
// longer pre-checks `imageExists`; the lookup inside `ModalClientLike.create` is the only one,
// and a gone image comes back as a typed result the adapter turns into `snapshot_expired`.

import { SandboxLifecycleManager, SandboxWorkspaceLostError } from '@ethosagent/execution-sandbox';
import { createMemoryLedger } from '@ethosagent/execution-sandbox/testing';
import { describe, expect, it } from 'vitest';
import { modalOver, specOf } from './helpers';

const names = (calls: { method: string }[]) => calls.map((c) => c.method);
const count = (calls: { method: string }[], m: string) =>
  calls.filter((c) => c.method === m).length;

describe('Modal restore image lookup', () => {
  it('a restore resolves the image once: no imageExists pre-check, one create', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    mock.calls.length = 0;
    await provider.restore(hib.handle, specOf());
    expect(count(mock.calls, 'imageExists')).toBe(0);
    expect(count(mock.calls, 'create')).toBe(1);
  });

  it('a seed create from a snapshot does no imageExists pre-check either', async () => {
    const { provider, mock } = modalOver();
    const src = await provider.create(specOf());
    const snap = await provider.snapshot?.(src, null);
    mock.calls.length = 0;
    await provider.create(specOf({ fromSnapshot: snap?.snapshotRef ?? '' }));
    expect(names(mock.calls)).not.toContain('imageExists');
    expect(count(mock.calls, 'create')).toBe(1);
  });

  it('a missing image on restore is snapshot_expired', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    mock.goneImages.add(hib.handle.snapshotRef ?? '');
    await expect(provider.restore(hib.handle, specOf())).rejects.toMatchObject({
      code: 'snapshot_expired',
      retryable: false,
    });
    expect(count(mock.calls, 'imageExists')).toBe(0);
  });

  it('a seed create of a deleted image is snapshot_expired', async () => {
    const { provider, mock } = modalOver();
    const src = await provider.create(specOf());
    const snap = await provider.snapshot?.(src, null);
    mock.goneImages.add(snap?.snapshotRef ?? '');
    await expect(
      provider.create(specOf({ fromSnapshot: snap?.snapshotRef ?? '' })),
    ).rejects.toMatchObject({ code: 'snapshot_expired' });
  });

  it('through the manager, an expired image marks a goal key lost', async () => {
    const { provider, mock } = modalOver();
    const ledger = createMemoryLedger();
    const lost: Array<[string, string]> = [];
    const manager = new SandboxLifecycleManager({
      provider,
      ledger,
      spec: {
        template: 'default',
        cpu: 2,
        memoryMb: 4096,
        egress: { mode: 'block', honoured: true },
        backstopIdleMs: 600_000,
      },
      processHolder: 'process:1:boot',
      onLost: (key, reason) => lost.push([key, reason]),
    });
    await manager.ensureRunning('goal:g1');
    await manager.hibernate('goal:g1', 'parked');
    const ref = ledger.getByKey('goal:g1')?.snapshotRef ?? '';
    expect(ref).not.toBe('');
    mock.goneImages.add(ref);
    await expect(manager.ensureRunning('goal:g1')).rejects.toBeInstanceOf(
      SandboxWorkspaceLostError,
    );
    expect(ledger.getByKey('goal:g1')?.state).toBe('lost');
    expect(lost).toEqual([['goal:g1', 'snapshot_expired']]);
  });
});
