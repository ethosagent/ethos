// The pure E2B mappings (plan 08 Task 1.1; plan 07 Task 4.1): spec -> create
// options, egress plan -> network options, hibernate mode -> pause mode, and
// SDK error -> SandboxProviderError.

import { egressPlan, METADATA_DENY } from '@ethosagent/execution-sandbox';
import { type EgressPlan, SandboxProviderError, type SandboxSpec } from '@ethosagent/types';
import { ALL_TRAFFIC } from 'e2b';
import { describe, expect, it } from 'vitest';
import {
  createOptsFor,
  E2B_ALL_TRAFFIC,
  e2bCapabilities,
  networkFor,
  networkUpdateFor,
  pauseModeFor,
  toProviderError,
} from '../map';

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  workspaceKey: 'goal:g1',
  template: 'my-template',
  cpu: 2,
  memoryMb: 4096,
  egress: { mode: 'block', honoured: true },
  tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
  backstopIdleMs: 600_000,
  ...over,
});

describe('createOptsFor', () => {
  it('maps template, timeout = backstop, pause on timeout, tags as metadata, cpu', () => {
    expect(createOptsFor(spec(), {})).toEqual({
      template: 'my-template',
      metadata: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
      timeoutMs: 600_000,
      cpuCount: 2,
      lifecycle: { onTimeout: 'pause', autoResume: false },
      allowInternetAccess: false,
    });
  });

  it('never carries an envs key, whatever the spec holds', () => {
    const opts = createOptsFor(spec(), {});
    expect(Object.keys(opts)).not.toContain('envs');
    expect(JSON.stringify(opts)).not.toMatch(/envs|secret/i);
  });

  it('the E2B template key overrides the deployment template', () => {
    expect(createOptsFor(spec(), { template: 'e2b-own' }).template).toBe('e2b-own');
  });

  it("the deployment placeholder 'default' leaves the SDK default (base)", () => {
    expect('template' in createOptsFor(spec({ template: 'default' }), {})).toBe(false);
  });

  it('a seed snapshot is the create source, over any template', () => {
    expect(createOptsFor(spec({ fromSnapshot: 'snap-1' }), { template: 'x' }).template).toBe(
      'snap-1',
    );
  });

  it('refuses a region pin without a vouched endpoint, as `region`', () => {
    const err = (() => {
      try {
        createOptsFor(spec({ region: 'eu' }), {});
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(err).toMatchObject({ code: 'region', retryable: false });
    expect(() => createOptsFor(spec({ region: 'eu' }), { domain: 'e2b.eu.example' })).not.toThrow();
  });
});

describe('networkFor', () => {
  it('block: no internet at all', () => {
    expect(networkFor({ mode: 'block', honoured: true })).toEqual({ allowInternetAccess: false });
  });

  it('open: internet with the deny list (metadata IPs) still denied', () => {
    expect(networkFor({ mode: 'open', honoured: true, deny: ['169.254.169.254/32'] })).toEqual({
      network: { denyOut: ['169.254.169.254/32'] },
    });
  });

  it('allowHosts: only those hosts, everything else denied', () => {
    expect(
      networkFor({ mode: 'allowHosts', hosts: ['github.com', '*.npmjs.org'], honoured: true }),
    ).toEqual({ network: { allowOut: ['github.com', '*.npmjs.org'], denyOut: [E2B_ALL_TRAFFIC] } });
  });

  it('allowCidrs: only those ranges, everything else denied', () => {
    expect(networkFor({ mode: 'allowCidrs', cidrs: ['10.0.0.0/8'], honoured: true })).toEqual({
      network: { allowOut: ['10.0.0.0/8'], denyOut: [E2B_ALL_TRAFFIC] },
    });
  });

  it('an allowlist with no entries is block-all, never open', () => {
    expect(networkFor({ mode: 'allowHosts', hosts: [], honoured: true })).toEqual({
      allowInternetAccess: false,
    });
  });

  it('E2B_ALL_TRAFFIC is the pinned SDK constant (dist/index.d.ts:10962)', () => {
    expect(E2B_ALL_TRAFFIC).toBe(ALL_TRAFFIC);
  });
});

describe('a mixed allowlist keeps its CIDRs (rule E1: never narrow silently)', () => {
  const mixed = egressPlan(
    { allow: ['github.com', '10.1.0.0/16'] },
    e2bCapabilities({ domain: true }),
  );

  it('egressPlan honours it as allowHosts with cidrs', () => {
    expect(mixed.mode).toBe('allowHosts');
    expect(mixed.honoured).toBe(true);
    expect(mixed.cidrs).toEqual(['10.1.0.0/16']);
  });

  it('networkFor sends hosts and CIDRs in allowOut', () => {
    expect(networkFor(mixed)).toEqual({
      network: { allowOut: ['github.com', '10.1.0.0/16'], denyOut: [E2B_ALL_TRAFFIC] },
    });
  });

  it('networkUpdateFor sends hosts and CIDRs in allowOut', () => {
    expect(networkUpdateFor(mixed, [])).toEqual({
      allowOut: ['github.com', '10.1.0.0/16'],
      denyOut: [E2B_ALL_TRAFFIC],
    });
  });
});

describe('networkFor: hostname deny (E1, F1)', () => {
  const hostDeny = { mode: 'open', honoured: true, deny: ['x.com', '169.254.169.254/32'] } as const;

  it('throws unsupported when a non-CIDR reaches denyOut, naming the entry', () => {
    expect(() => networkFor(hostDeny)).toThrow(
      expect.objectContaining({ code: 'unsupported', retryable: false }),
    );
    expect(() => networkFor(hostDeny)).toThrow(/x\.com/);
  });

  it('networkUpdateFor refuses it too', () => {
    expect(() => networkUpdateFor(hostDeny, [])).toThrow(/x\.com/);
  });

  it('end to end: a personality with deny [x.com] runs blocked (allowInternetAccess false), honoured: false', () => {
    const plan = egressPlan({ deny: ['x.com'] }, e2bCapabilities({ domain: false }));
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(networkFor(plan)).toEqual({ allowInternetAccess: false });
  });

  it('end to end: CIDR denies still reach denyOut with the floor', () => {
    const plan = egressPlan(
      { allow: ['*'], deny: ['10.0.0.0/8'] },
      e2bCapabilities({ domain: false }),
    );
    expect(plan.mode).toBe('open');
    expect(networkFor(plan).network?.denyOut).toEqual(
      expect.arrayContaining(['10.0.0.0/8', ...METADATA_DENY]),
    );
  });
});

describe('allowlist plans refuse a deny entry beyond the metadata floor (reviewer fix 6)', () => {
  // E2B lets allowOut beat denyOut, so a user deny that overlaps an allowed entry would not be
  // enforced; the adapter refuses it rather than report honoured: true (mirrors Modal's rule).
  const floor = [...METADATA_DENY];
  const plans = {
    allowCidrs: {
      mode: 'allowCidrs',
      cidrs: ['10.0.0.0/8'],
      deny: ['10.1.0.0/16', ...floor],
      honoured: true,
    },
    allowHosts: {
      mode: 'allowHosts',
      hosts: ['github.com'],
      deny: ['10.1.0.0/16', ...floor],
      honoured: true,
    },
  } as const;

  for (const [name, plan] of Object.entries(plans)) {
    it(`networkFor refuses a CIDR deny under ${name}, naming the entry`, () => {
      expect(() => networkFor(plan)).toThrow(
        expect.objectContaining({ code: 'unsupported', retryable: false }),
      );
      expect(() => networkFor(plan)).toThrow(/10\.1\.0\.0\/16/);
    });

    it(`networkUpdateFor refuses a CIDR deny under ${name}, naming the entry`, () => {
      expect(() => networkUpdateFor(plan, [])).toThrow(
        expect.objectContaining({ code: 'unsupported', retryable: false }),
      );
      expect(() => networkUpdateFor(plan, [])).toThrow(/10\.1\.0\.0\/16/);
    });
  }

  it('refuses a hostname deny under an allowlist too', () => {
    const plan: EgressPlan = {
      mode: 'allowHosts',
      hosts: ['github.com'],
      deny: ['x.com'],
      honoured: true,
    };
    expect(() => networkFor(plan)).toThrow(/x\.com/);
    expect(() => networkUpdateFor(plan, [])).toThrow(/x\.com/);
  });

  it('the metadata floor alone is fine under an allowlist', () => {
    const plan: EgressPlan = {
      mode: 'allowCidrs',
      cidrs: ['10.0.0.0/8'],
      deny: floor,
      honoured: true,
    };
    expect(networkFor(plan)).toEqual({
      network: { allowOut: ['10.0.0.0/8'], denyOut: [E2B_ALL_TRAFFIC] },
    });
    expect(networkUpdateFor(plan, [])).toEqual({
      allowOut: ['10.0.0.0/8'],
      denyOut: [E2B_ALL_TRAFFIC],
    });
  });

  it('an empty allowlist (block) carries no deny entries to refuse', () => {
    const plan: EgressPlan = {
      mode: 'allowHosts',
      hosts: [],
      deny: ['10.1.0.0/16'],
      honoured: true,
    };
    expect(networkFor(plan)).toEqual({ allowInternetAccess: false });
  });
});

describe('pauseModeFor', () => {
  it('memory is a full snapshot, filesystem is filesystem', () => {
    expect(pauseModeFor('memory')).toBe('full');
    expect(pauseModeFor('filesystem')).toBe('filesystem');
  });
});

describe('toProviderError', () => {
  const named = (name: string, statusCode?: number) =>
    Object.assign(new Error(`${name} happened`), { name, statusCode });

  it.each([
    ['ServiceBusyError', undefined, 'busy', true],
    ['RateLimitError', undefined, 'quota', true],
    ['AuthenticationError', undefined, 'auth', false],
    ['SandboxNotFoundError', 404, 'not_found', false],
    ['NotFoundError', undefined, 'not_found', false],
    ['FileNotFoundError', undefined, 'not_found', false],
    ['SandboxNotRunningError', undefined, 'not_found', false],
    ['SandboxUnreachableError', undefined, 'unavailable', true],
    ['TimeoutError', undefined, 'unavailable', true],
    ['SandboxError', 503, 'busy', true],
    ['SandboxError', 401, 'auth', false],
    ['SandboxError', 429, 'quota', true],
    ['SandboxError', 404, 'not_found', false],
    ['SandboxError', 500, 'unknown', false],
  ])('%s (%s) -> %s', (name, status, code, retryable) => {
    const e = toProviderError(named(name, status));
    expect(e).toBeInstanceOf(SandboxProviderError);
    expect([e.code, e.retryable]).toEqual([code, retryable]);
  });

  it('passes a SandboxProviderError through unchanged', () => {
    const own = new SandboxProviderError('region', false, 'x');
    expect(toProviderError(own)).toBe(own);
  });

  it('anything that is not an error shape is unknown', () => {
    expect(toProviderError('boom').code).toBe('unknown');
    expect(toProviderError({ nope: 1 }).code).toBe('unknown');
  });
});

describe('e2bCapabilities', () => {
  it('declares what the pinned SDK and this adapter do', () => {
    expect(e2bCapabilities({ domain: false })).toEqual({
      provider: 'e2b',
      hibernate: 'memory',
      resumeIdentity: 'same',
      snapshotTtlMs: null,
      snapshot: true,
      egress: 'cidr+domain',
      egressDeny: 'cidr',
      egressLive: false,
      stdin: true,
      ports: 'none',
      fork: false,
      gpu: false,
      regions: 'unpinnable',
      selfHosted: false,
      maxSessionMs: 86_400_000,
      idleBackstop: 'pause',
      credentialProxy: true,
    });
  });

  it('a vouched endpoint (domain) makes the region the operator’s, and self-hosted', () => {
    const c = e2bCapabilities({ domain: true });
    expect([c.regions, c.selfHosted]).toEqual(['operator', true]);
  });
});

// E2B lets an `allowOut` entry beat a `denyOut` entry, so the metadata floor must never be in
// `allowOut`: `egressPlan` (execution-sandbox src/egress.ts) refuses such a plan before it gets here.
describe('networkFor over egressPlan — the metadata floor stays closed', () => {
  const caps = e2bCapabilities({ domain: false });
  it.each(['169.254.0.0/16', '0.0.0.0/0', '::/0', '100.64.0.0/10'])(
    'an allow of %s never reaches allowOut',
    (cidr) => {
      for (const plan of [
        egressPlan({ allow: ['github.com', cidr] }, caps),
        egressPlan({ allow: ['*'] }, caps, ['github.com', cidr]),
      ]) {
        const net = networkFor(plan);
        expect(net).toEqual({ allowInternetAccess: false });
        expect(net.network?.allowOut ?? []).not.toContain(cidr);
      }
    },
  );
});
