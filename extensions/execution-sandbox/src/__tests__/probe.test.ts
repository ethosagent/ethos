// The startup capability probe (plan 08 S13, N3): over-claims are downgraded, a provider whose
// box never runs fails the probe, the probe box is always destroyed, and the result is cached
// per (provider, version).

import type {
  ExecChunk,
  SandboxCapabilities,
  SandboxProvider,
  SandboxSpec,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { providerView } from '../effective-provider';
import { effectiveCapabilities, PROBE_TAG, probeOnce, probeProvider } from '../probe';
import {
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxProvider,
} from '../testing';

const exit = (code: number): AsyncIterable<ExecChunk> =>
  (async function* () {
    yield { stream: 'exit', code } as const;
  })();

interface Rig {
  fake: FakeSandboxProvider;
  provider: SandboxProvider;
}

/** A fake that claims `claims` and behaves as `fakeMode`; curl exits `curl` (7 = blocked). */
function rig(o: {
  fakeMode?: 'memory' | 'filesystem' | 'none';
  claims?: Partial<SandboxCapabilities>;
  curl?: number;
  override?: Partial<SandboxProvider>;
}): Rig {
  const fake = createFakeSandboxProvider({
    mode: o.fakeMode ?? 'memory',
    name: 'acme/cloud',
    stdin: true,
    egress: 'cidr+domain',
  });
  const view = providerView(fake, { capabilities: { ...fake.capabilities, ...o.claims } });
  const curl = o.curl ?? 7;
  const provider: SandboxProvider = {
    ...view,
    exec: (h, cmd, opts) => (cmd.startsWith('curl ') ? exit(curl) : fake.exec(h, cmd, opts)),
    ...o.override,
  };
  return { fake, provider };
}

const probe = (p: SandboxProvider) => probeProvider(p, { version: '1.0.0', clock: () => 42 });

describe('probeProvider', () => {
  it('passes an honest provider, tags its one box ethos.probe=1 and destroys it', async () => {
    const { fake, provider } = rig({});
    const r = await probe(provider);
    expect(r).toEqual({
      provider: 'acme/cloud',
      version: '1.0.0',
      ranAt: 42,
      status: 'passed',
      findings: [],
      declaredKey: expect.any(String),
    });
    const creates = fake.calls.filter((c) => c.method === 'create');
    expect(creates).toHaveLength(1);
    const spec = creates[0]?.args[0] as SandboxSpec | undefined;
    expect(spec?.tags).toMatchObject(PROBE_TAG);
    expect(fake.control.boxIds()).toEqual([]);
  });

  it('downgrades a memory claim on a filesystem-only provider to filesystem', async () => {
    const { provider } = rig({ fakeMode: 'filesystem', claims: { hibernate: 'memory' } });
    const r = await probe(provider);
    expect(r.status).toBe('downgraded');
    expect(r.findings).toEqual([
      {
        capability: 'hibernate',
        declared: 'memory',
        effective: 'filesystem',
        reason: 'asked for memory, performed filesystem',
      },
    ]);
    expect(effectiveCapabilities(provider.capabilities, r).hibernate).toBe('filesystem');
  });

  it('downgrades a memory claim whose restore drops processes, even when it reports memory', async () => {
    const { fake, provider } = rig({});
    provider.hibernate = async (h) => {
      const res = await fake.hibernate(h, 'filesystem');
      return { ...res, performed: 'memory' };
    };
    const r = await probe(provider);
    expect(r.findings.map((f) => [f.capability, f.effective, f.reason])).toEqual([
      ['hibernate', 'filesystem', 'a marker process did not survive the restore'],
    ]);
  });

  it('downgrades unenforced domain egress to block-all (onoff)', async () => {
    const { provider } = rig({ claims: { egress: 'domain' }, curl: 0 });
    const r = await probe(provider);
    expect(r.findings).toEqual([
      expect.objectContaining({ capability: 'egress', declared: 'domain', effective: 'onoff' }),
    ]);
    expect(effectiveCapabilities(provider.capabilities, r).egress).toBe('onoff');
  });

  it('downgrades an unenforced block-only claim to none, and a box without curl fails closed', async () => {
    const open = await probe(rig({ claims: { egress: 'cidr' }, curl: 0 }).provider);
    expect(open.findings[0]).toMatchObject({ capability: 'egress', effective: 'none' });
    const noCurl = await probe(rig({ curl: 127 }).provider);
    expect(noCurl.findings[0]).toMatchObject({
      capability: 'egress',
      effective: 'onoff',
      reason: expect.stringContaining('curl is not installed'),
    });
  });

  it('downgrades a stdin claim that does not echo to false', async () => {
    const { fake, provider } = rig({});
    const exec = provider.exec;
    provider.exec = (h, cmd, opts) => exec(h, cmd, { ...opts, stdin: undefined });
    void fake;
    const r = await probe(provider);
    expect(r.findings).toEqual([
      expect.objectContaining({ capability: 'stdin', declared: true, effective: false }),
    ]);
    expect(effectiveCapabilities(provider.capabilities, r).stdin).toBe(false);
  });

  it('fails entirely when the box cannot be created, naming the step', async () => {
    const { provider } = rig({
      override: {
        create: async () => {
          throw new Error('quota exceeded');
        },
      },
    });
    const r = await probe(provider);
    expect(r).toMatchObject({
      status: 'failed',
      failure: { step: 'create', error: 'quota exceeded' },
    });
    expect(effectiveCapabilities(provider.capabilities, r)).toEqual(provider.capabilities);
  });

  it('destroys the probe box even when a step throws, and the throw counts as a downgrade', async () => {
    const { fake, provider } = rig({
      override: {
        hibernate: async () => {
          throw new Error('pause exploded');
        },
      },
    });
    const r = await probe(provider);
    expect(r.findings).toEqual([
      expect.objectContaining({ capability: 'hibernate', effective: 'none' }),
    ]);
    expect(fake.calls.filter((c) => c.method === 'destroy')).toHaveLength(1);
    expect(fake.control.boxIds()).toEqual([]);
  });

  it('reports an unavailable provider as failed at isAvailable, creating nothing', async () => {
    const { fake, provider } = rig({ override: { isAvailable: async () => false } });
    expect((await probe(provider)).failure?.step).toBe('isAvailable');
    expect(fake.calls.some((c) => c.method === 'create')).toBe(false);
  });
});

describe('effectiveCapabilities', () => {
  it('never raises a capability, whatever a finding says', () => {
    const declared = rig({ claims: { hibernate: 'filesystem', egress: 'onoff', stdin: false } })
      .provider.capabilities;
    const eff = effectiveCapabilities(declared, {
      status: 'downgraded',
      findings: [
        { capability: 'hibernate', declared: 'filesystem', effective: 'memory', reason: 'x' },
        { capability: 'egress', declared: 'onoff', effective: 'cidr+domain', reason: 'x' },
        { capability: 'stdin', declared: false, effective: true, reason: 'x' },
      ],
    });
    expect(eff).toEqual(declared);
  });
});

describe('effectiveCapabilities: egressDeny clamp', () => {
  const downgradeTo = (effective: 'none' | 'onoff' | 'cidr' | 'domain' | 'cidr+domain') => ({
    status: 'downgraded' as const,
    findings: [{ capability: 'egress' as const, declared: 'cidr+domain', effective, reason: 'x' }],
  });
  const declared = (egressDeny?: SandboxCapabilities['egressDeny']) =>
    rig({ claims: { egress: 'cidr+domain', ...(egressDeny ? { egressDeny } : {}) } }).provider
      .capabilities;

  it.each([
    ['onoff', 'cidr+domain', 'none'],
    ['none', 'cidr', 'none'],
    ['cidr', 'cidr+domain', 'cidr'],
    ['domain', 'cidr+domain', 'domain'],
    ['cidr', 'domain', 'none'],
    ['domain', 'cidr', 'none'],
    ['cidr+domain', 'cidr', 'cidr'],
    ['cidr+domain', 'domain', 'domain'],
  ] as const)('egress downgraded to %s clamps declared egressDeny %s to %s', (eff, deny, want) => {
    const out = effectiveCapabilities(declared(deny), downgradeTo(eff));
    expect(out.egressDeny).toBe(want);
  });

  it('never reports egressDeny wider than the effective egress', () => {
    const out = effectiveCapabilities(declared('cidr+domain'), downgradeTo('cidr'));
    expect(out.egress).toBe('cidr');
    expect(out.egressDeny).toBe('cidr');
  });

  it('leaves an absent egressDeny absent (it reads as the clamped egress)', () => {
    const out = effectiveCapabilities(declared(), downgradeTo('onoff'));
    expect(out.egressDeny).toBeUndefined();
  });

  it('clamps a declared egressDeny wider than a probe-free egress too', () => {
    const wide = rig({ claims: { egress: 'cidr', egressDeny: 'cidr+domain' } }).provider
      .capabilities;
    expect(effectiveCapabilities(wide, { status: 'passed', findings: [] }).egressDeny).toBe('cidr');
  });
});

describe('probeOnce', () => {
  it('re-probes only on a new package version (and after a failure)', async () => {
    const ledger = createMemoryLedger();
    const { fake, provider } = rig({});
    const creates = () => fake.calls.filter((c) => c.method === 'create').length;
    await probeOnce({ ledger, provider, options: { version: '1.0.0' } });
    await probeOnce({ ledger, provider, options: { version: '1.0.0' } });
    expect(creates()).toBe(1);
    await probeOnce({ ledger, provider, options: { version: '1.1.0' } });
    expect(creates()).toBe(2);
    expect(ledger.providerProbe('acme/cloud', '1.1.0')?.status).toBe('passed');

    ledger.recordProviderProbe({
      provider: 'acme/cloud',
      version: '2.0.0',
      ranAt: 1,
      status: 'failed',
      findings: [],
      failure: { step: 'create', error: 'blip' },
    });
    expect((await probeOnce({ ledger, provider, options: { version: '2.0.0' } }))?.status).toBe(
      'passed',
    );
  });

  it('re-probes when the declared claims change at the same version (a setting)', async () => {
    const ledger = createMemoryLedger();
    const honest = rig({ fakeMode: 'filesystem', claims: { hibernate: 'filesystem' } });
    expect(
      (await probeOnce({ ledger, provider: honest.provider, options: { version: '1' } }))?.status,
    ).toBe('passed');
    const liar = rig({ fakeMode: 'filesystem', claims: { hibernate: 'memory' } });
    const again = await probeOnce({ ledger, provider: liar.provider, options: { version: '1' } });
    expect(again?.status).toBe('downgraded');
    expect(liar.fake.calls.some((c) => c.method === 'create')).toBe(true);
  });

  it('stores nothing for an unavailable provider', async () => {
    const ledger = createMemoryLedger();
    const { provider } = rig({ override: { isAvailable: async () => false } });
    expect(await probeOnce({ ledger, provider, options: { version: '1.0.0' } })).toBeNull();
    expect(ledger.providerProbe('acme/cloud', '1.0.0')).toBeNull();
  });
});
