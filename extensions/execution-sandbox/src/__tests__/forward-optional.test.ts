// `forwardOptional` (effective-provider.ts): every wrapper keeps every optional provider method.
import type { SandboxProvider } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { withCredentialProxy } from '../credential-proxy';
import { forwardOptional, OPTIONAL_COVERS_CONTRACT, providerView } from '../effective-provider';
import { withEgressGuard } from '../egress-guard';
import { createFakeSandboxProvider } from '../testing';
import { BASE_SPEC } from './manager-helpers';

const full = () =>
  createFakeSandboxProvider({
    mode: 'filesystem',
    snapshot: true,
    deleteSnapshot: true,
    credentialProxy: true,
  });

describe('forwardOptional', () => {
  it('the optional list covers every optional member of the contract (compile-time gate)', () => {
    expect(OPTIONAL_COVERS_CONTRACT).toBe(true);
  });

  it('deleteSnapshot survives raw -> providerView -> withEgressGuard -> withCredentialProxy', async () => {
    const raw = full();
    const view = providerView(raw, {});
    const guarded = withEgressGuard(view, { acceptUnfiltered: false });
    const proxied = withCredentialProxy(guarded, { rules: async () => [] });
    for (const layer of [view, guarded, proxied])
      expect(layer.deleteSnapshot).toBeTypeOf('function');
    const h = await raw.create({ ...BASE_SPEC, workspaceKey: 'k', tags: {} });
    const snap = await raw.snapshot?.(h, null);
    expect(raw.control.snapshotRefs()).toEqual([snap?.snapshotRef]);
    await proxied.deleteSnapshot?.(snap?.snapshotRef ?? '');
    expect(raw.control.snapshotRefs()).toEqual([]);
    // Idempotent through the stack: an already-deleted ref resolves.
    await expect(proxied.deleteSnapshot?.('gone')).resolves.toBeUndefined();
  });

  it('a method the inner provider lacks stays absent in every layer', () => {
    const bare = createFakeSandboxProvider({ mode: 'filesystem' });
    for (const layer of [
      providerView(bare, {}),
      withEgressGuard(bare, { acceptUnfiltered: true }),
      withCredentialProxy(bare, { rules: async () => [] }),
    ]) {
      expect(layer.deleteSnapshot).toBeUndefined();
      expect(layer.snapshot).toBeUndefined();
    }
  });

  it('keeps each wrapper own behaviour: the proxy hides the bind port, the guard still refuses', async () => {
    const raw = full();
    expect(withCredentialProxy(raw, { rules: async () => [] }).bindCredentialProxy).toBeUndefined();
    expect(providerView(raw, {}).bindCredentialProxy).toBeTypeOf('function');
    const none = createFakeSandboxProvider({ mode: 'filesystem', egress: 'none', snapshot: true });
    const guarded = withEgressGuard(none, { acceptUnfiltered: false });
    await expect(
      guarded.create({ ...BASE_SPEC, workspaceKey: 'k', tags: {} }),
    ).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it('wraps replace the pass-through; null drops the method', () => {
    const inner = full() as SandboxProvider;
    const out = forwardOptional(inner, { snapshot: null, touch: null });
    expect(out.snapshot).toBeUndefined();
    expect(out.deleteSnapshot).toBeTypeOf('function');
  });
});
