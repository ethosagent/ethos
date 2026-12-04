// The manager-level egress fail-closed guard (plan sandbox-closeout T4): a provider whose
// effective egress is `none` gets no box created, restored or forked without the operator's
// opt-in; the inner provider sees zero calls on a refusal.
import type { SandboxCapabilities, SandboxProvider, SandboxSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { providerView } from '../effective-provider';
import { withEgressGuard } from '../egress-guard';
import { createFakeSandboxProvider } from '../testing';
import { BASE_SPEC } from './manager-helpers';

const SPEC: SandboxSpec = {
  ...BASE_SPEC,
  workspaceKey: 'goal:g1',
  tags: {},
};
const HANDLE = { providerId: 'x', provider: 'fake' } as never;

function recorded(egress: SandboxCapabilities['egress']) {
  const fake = createFakeSandboxProvider({ mode: 'filesystem', egress });
  const calls: string[] = [];
  const inner: SandboxProvider = {
    capabilities: fake.capabilities,
    isAvailable: () => fake.isAvailable(),
    create: (spec, signal) => {
      calls.push('create');
      return fake.create(spec, signal);
    },
    exec: (h, cmd, o) => fake.exec(h, cmd, o),
    hibernate: (h, m) => fake.hibernate(h, m),
    restore: (h, spec) => {
      calls.push('restore');
      return fake.restore(h, spec);
    },
    destroy: (h) => fake.destroy(h),
    status: (h) => fake.status(h),
    list: (t) => fake.list(t),
    readFile: (h, p) => fake.readFile(h, p),
    writeFile: (h, p, d) => fake.writeFile(h, p, d),
    fork: async (_h, spec) => {
      calls.push('fork');
      return fake.create(spec);
    },
  };
  return { inner, calls };
}

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err as { code?: string; message: string };
  }
  return undefined;
};

describe('withEgressGuard', () => {
  it('egress none without the opt-in: create, restore and fork reject unsupported, naming the key', async () => {
    const { inner, calls } = recorded('none');
    const guarded = withEgressGuard(inner, { acceptUnfiltered: false });
    for (const run of [
      () => guarded.create(SPEC),
      () => guarded.restore(HANDLE, SPEC),
      () => guarded.fork?.(HANDLE, SPEC) ?? Promise.resolve(),
    ]) {
      const e = await refusal(run());
      expect(e?.code).toBe('unsupported');
      expect(e?.message).toContain('execution.sandbox.providers.fake.acceptUnfilteredEgress');
    }
    expect(calls).toEqual([]);
  });

  it('egress none with the opt-in passes through', async () => {
    const { inner, calls } = recorded('none');
    const guarded = withEgressGuard(inner, { acceptUnfiltered: true });
    const h = await guarded.create(SPEC);
    await guarded.restore(h, SPEC);
    await guarded.fork?.(h, SPEC);
    expect(calls).toEqual(['create', 'restore', 'fork']);
  });

  it('cidr and domain providers always pass through', async () => {
    for (const egress of ['cidr', 'domain', 'cidr+domain'] as const) {
      const { inner, calls } = recorded(egress);
      await withEgressGuard(inner, { acceptUnfiltered: false }).create(SPEC);
      expect(calls, egress).toEqual(['create']);
    }
  });

  it('a provider claiming domain that the probe downgraded to none is refused', async () => {
    const { inner, calls } = recorded('domain');
    const view = providerView(inner, {
      capabilities: { ...inner.capabilities, egress: 'none' },
    });
    const e = await refusal(withEgressGuard(view, { acceptUnfiltered: false }).create(SPEC));
    expect(e?.code).toBe('unsupported');
    expect(calls).toEqual([]);
  });

  it('reads the capabilities of the provider it wraps', () => {
    const { inner } = recorded('cidr');
    expect(withEgressGuard(inner, { acceptUnfiltered: false }).capabilities).toBe(
      inner.capabilities,
    );
  });
});
