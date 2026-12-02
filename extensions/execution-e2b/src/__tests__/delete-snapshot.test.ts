// E2B `deleteSnapshot` (plan closeout T8): the port method deletes through
// `Sandbox.deleteSnapshot` (d.ts:10724), and an unknown snapshot resolves.
import { describe, expect, it } from 'vitest';
import { e2bCapabilities } from '../index';
import { e2bOver, specOf } from './helpers';

const callsOf = (calls: { method: string; args: unknown[] }[], method: string) =>
  calls.filter((c) => c.method === method);

describe('E2B deleteSnapshot', () => {
  it('is implemented, and the snapshot capability is declared', () => {
    const { provider } = e2bOver();
    expect(e2bCapabilities({ domain: false }).snapshot).toBe(true);
    expect(typeof provider.deleteSnapshot).toBe('function');
  });

  it('deletes a taken snapshot through the SDK facade', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, null);
    const ref = snap?.snapshotRef ?? '';
    expect(mock.fake.control.snapshotRefs()).toContain(ref);
    await provider.deleteSnapshot?.(ref);
    expect(callsOf(mock.calls, 'deleteSnapshot').map((c) => c.args)).toEqual([[ref]]);
    expect(mock.fake.control.snapshotRefs()).not.toContain(ref);
  });

  it('resolves for an unknown id, and again for a second delete', async () => {
    const { provider } = e2bOver();
    await expect(provider.deleteSnapshot?.('no-such-snapshot')).resolves.toBeUndefined();
    const h = await provider.create(specOf());
    const ref = (await provider.snapshot?.(h, null))?.snapshotRef ?? '';
    await provider.deleteSnapshot?.(ref);
    await expect(provider.deleteSnapshot?.(ref)).resolves.toBeUndefined();
  });

  it('a failing delete is a typed provider error', async () => {
    const { provider, mock } = e2bOver();
    mock.client.deleteSnapshot = async () => {
      throw new (await import('./mock-e2b')).MockE2BError('AuthenticationError', 'bad key', 401);
    };
    await expect(provider.deleteSnapshot?.('snap-1')).rejects.toMatchObject({ code: 'auth' });
  });
});
