// Modal `deleteSnapshot` (plan: sandbox-closeout T7): an image delete that is idempotent for a
// gone image and loud for any other failure, plus the image bookkeeping of destroy and restore.

import { describe, expect, it } from 'vitest';
import { modalOver, specOf } from './helpers';

const deleted = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter((c) => c.method === 'deleteImage').map((c) => c.args[0]);

describe('Modal deleteSnapshot', () => {
  it('is declared on the provider', () => {
    expect(typeof modalOver().provider.deleteSnapshot).toBe('function');
  });

  it('deletes the image of a snapshot', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, null);
    await provider.deleteSnapshot?.(snap?.snapshotRef ?? '');
    expect(deleted(mock.calls)).toEqual([snap?.snapshotRef]);
    expect(mock.goneImages.has(snap?.snapshotRef ?? '')).toBe(true);
  });

  it('twice resolves: a gone image is success', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, null);
    await provider.deleteSnapshot?.(snap?.snapshotRef ?? '');
    await expect(provider.deleteSnapshot?.(snap?.snapshotRef ?? '')).resolves.toBeUndefined();
  });

  it('an unknown ref resolves', async () => {
    const { provider } = modalOver();
    await expect(provider.deleteSnapshot?.('fake-snap-never')).resolves.toBeUndefined();
  });

  it('a server error rejects with a typed error', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, null);
    mock.faults.deleteImageFails = 1;
    await expect(provider.deleteSnapshot?.(snap?.snapshotRef ?? '')).rejects.toMatchObject({
      code: 'unavailable',
    });
  });
});

describe('Modal destroy and restore image bookkeeping', () => {
  it('destroy deletes the handle snapshotRef (latest checkpoint or hibernate image)', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, null);
    const ref = snap?.snapshotRef ?? '';
    await provider.destroy({ ...h, snapshotRef: ref });
    expect(deleted(mock.calls)).toContain(ref);
  });

  it("destroy deletes a restored box's source image, carried as its snapshotRef", async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    const src = hib.handle.snapshotRef ?? '';
    const restored = await provider.restore(hib.handle, specOf());
    mock.calls.length = 0;
    await provider.destroy(restored.handle);
    expect(deleted(mock.calls)).toContain(src);
  });

  it('restore returns the source image ref so an early idle-out can restore again', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    const restored = await provider.restore(hib.handle, specOf());
    expect(restored.handle.snapshotRef).toBe(hib.handle.snapshotRef);
  });
});
