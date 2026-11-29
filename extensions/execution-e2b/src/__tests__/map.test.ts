// The pure E2B mappings (plan 08 Task 1.1; plan 07 Task 4.1): spec -> create
// options, egress plan -> network options, hibernate mode -> pause mode, and
// SDK error -> SandboxProviderError.

import { egressPlan } from '@ethosagent/execution-sandbox';
import { SandboxProviderError, type SandboxSpec } from '@ethosagent/types';
import { ALL_TRAFFIC } from 'e2b';
import { describe, expect, it } from 'vitest';
import {
  createOptsFor,
  E2B_ALL_TRAFFIC,
  e2bCapabilities,
  networkFor,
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
      egressLive: false,
      stdin: true,
      ports: 'none',
      fork: false,
      gpu: false,
      regions: 'unpinnable',
      selfHosted: false,
      maxSessionMs: 86_400_000,
      idleBackstop: 'pause',
      credentialProxy: false,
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
