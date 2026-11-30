// Pure mappings: capabilities, the egress plan as a Vercel network policy (fail closed, the
// metadata floor always denied), create options, and error mapping.
import { egressPlan, METADATA_DENY } from '@ethosagent/execution-sandbox';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createOptsFor,
  hibernationOf,
  networkPolicyFor,
  toProviderError,
  VERCEL_PLAN_MAX_MS,
  VERCEL_REGIONS,
  vercelCapabilities,
} from '../map';
import { specOf } from './helpers';
import { MockApiError } from './mock-vercel';

const floor = [...METADATA_DENY];

describe('vercelCapabilities', () => {
  it('declares what dist/*.d.ts supports', () => {
    expect(vercelCapabilities({ plan: 'hobby' })).toEqual({
      provider: 'vercel',
      hibernate: 'filesystem',
      resumeIdentity: 'same',
      snapshotTtlMs: 30 * 86_400_000,
      snapshot: true,
      egress: 'cidr+domain',
      egressDeny: 'cidr',
      egressLive: true,
      stdin: true,
      ports: 'none',
      fork: false,
      gpu: false,
      regions: VERCEL_REGIONS,
      selfHosted: false,
      maxSessionMs: 2_700_000,
      idleBackstop: 'stop',
      credentialProxy: true,
    });
  });

  it('lists the 19 SDK regions', () => {
    expect(VERCEL_REGIONS).toHaveLength(19);
    expect(VERCEL_REGIONS).toContain('iad1');
    expect(VERCEL_REGIONS).toContain('kix1');
  });

  it('maxSessionMs follows the plan: hobby 45 min, pro 24 h', () => {
    expect(vercelCapabilities({ plan: 'hobby' }).maxSessionMs).toBe(45 * 60_000);
    expect(vercelCapabilities({ plan: 'pro' }).maxSessionMs).toBe(86_400_000);
    expect(VERCEL_PLAN_MAX_MS).toEqual({ hobby: 2_700_000, pro: 86_400_000 });
  });
});

describe('networkPolicyFor', () => {
  it('block and an unhonoured plan are deny-all', () => {
    expect(networkPolicyFor({ mode: 'block', honoured: true })).toBe('deny-all');
    expect(networkPolicyFor({ mode: 'allowHosts', hosts: ['a.com'], honoured: false })).toBe(
      'deny-all',
    );
  });

  it('open is every domain minus the denied subnets, and the floor is always denied', () => {
    expect(networkPolicyFor({ mode: 'open', honoured: true })).toEqual({
      allow: { '*': [] },
      subnets: { deny: floor },
    });
    const p = networkPolicyFor({ mode: 'open', deny: ['10.0.0.0/8'], honoured: true });
    expect(p).toEqual({ allow: { '*': [] }, subnets: { deny: ['10.0.0.0/8', ...floor] } });
  });

  it('allowHosts is a domain allowlist with the floor denied', () => {
    expect(
      networkPolicyFor({
        mode: 'allowHosts',
        hosts: ['github.com', '*.npmjs.org'],
        honoured: true,
      }),
    ).toEqual({ allow: ['github.com', '*.npmjs.org'], subnets: { deny: floor } });
  });

  it('allowHosts with cidrs adds a subnet allow', () => {
    expect(
      networkPolicyFor({
        mode: 'allowHosts',
        hosts: ['github.com'],
        cidrs: ['203.0.113.0/24'],
        honoured: true,
      }),
    ).toEqual({
      allow: ['github.com'],
      subnets: { allow: ['203.0.113.0/24'], deny: floor },
    });
  });

  it('allowCidrs is a subnet allow with no domains; a bare IP becomes a host route', () => {
    expect(
      networkPolicyFor({
        mode: 'allowCidrs',
        cidrs: ['203.0.113.0/24', '198.51.100.7'],
        honoured: true,
      }),
    ).toEqual({ subnets: { allow: ['203.0.113.0/24', '198.51.100.7/32'], deny: floor } });
  });

  it('an allowlist with no entries is deny-all', () => {
    expect(networkPolicyFor({ mode: 'allowHosts', hosts: [], honoured: true })).toBe('deny-all');
    expect(networkPolicyFor({ mode: 'allowCidrs', cidrs: [], honoured: true })).toBe('deny-all');
  });

  it('refuses a hostname deny it cannot represent (fail closed, not dropped)', () => {
    expect(() =>
      networkPolicyFor({ mode: 'open', deny: ['evil.example.com'], honoured: true }),
    ).toThrowError(expect.objectContaining({ code: 'unsupported' }));
  });

  it('a hostname deny is moot under deny-all: block and unhonoured plans are not refused (S4)', () => {
    expect(networkPolicyFor({ mode: 'block', deny: ['evil.example.com'], honoured: true })).toBe(
      'deny-all',
    );
    expect(
      networkPolicyFor({ mode: 'open', deny: ['evil.example.com'], honoured: false, reason: 'x' }),
    ).toBe('deny-all');
  });

  it('refuses an allow that overlaps the metadata floor', () => {
    for (const cidr of [
      '169.254.0.0/16',
      '0.0.0.0/0',
      '::/0',
      '100.64.0.0/10',
      '169.254.169.254',
    ]) {
      expect(() =>
        networkPolicyFor({ mode: 'allowCidrs', cidrs: [cidr], honoured: true }),
      ).toThrowError(expect.objectContaining({ code: 'unsupported' }));
    }
  });
});

describe('createOptsFor', () => {
  const cfg = { maxSessionMs: 2_700_000 };

  it('maps the spec and sends no env', () => {
    const o = createOptsFor(specOf({ region: 'fra1' }), cfg);
    expect(o).toEqual({
      region: 'fra1',
      vcpus: 2,
      timeoutMs: 600_000,
      tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
      networkPolicy: 'deny-all',
      snapshotExpirationMs: 30 * 86_400_000,
    });
    expect(Object.keys(o)).not.toContain('env');
  });

  it('never runs past the plan max: the backstop is capped', () => {
    expect(createOptsFor(specOf({ backstopIdleMs: 99_999_999 }), cfg).timeoutMs).toBe(2_700_000);
  });

  it('covers the memory ask with vCPUs (2048 MB each)', () => {
    expect(createOptsFor(specOf({ cpu: 1, memoryMb: 8192 }), cfg).vcpus).toBe(4);
    expect(createOptsFor(specOf({ cpu: 4, memoryMb: 1024 }), cfg).vcpus).toBe(4);
  });

  it('image precedence: seed snapshot, then config, then the deployment template', () => {
    expect(
      createOptsFor(specOf({ fromSnapshot: 'snap_1', template: 'x' }), { ...cfg, image: 'img' }),
    ).toMatchObject({
      snapshotId: 'snap_1',
    });
    expect(
      createOptsFor(specOf({ fromSnapshot: 'snap_1' }), { ...cfg, image: 'img' }),
    ).not.toHaveProperty('image');
    expect(createOptsFor(specOf({ template: 'tpl' }), { ...cfg, image: 'img' })).toMatchObject({
      image: 'img',
    });
    expect(createOptsFor(specOf({ template: 'tpl' }), cfg)).toMatchObject({ image: 'tpl' });
    expect(createOptsFor(specOf({ template: 'default' }), cfg)).not.toHaveProperty('image');
  });

  it('refuses a region outside the SDK list before any call', () => {
    expect(() => createOptsFor(specOf({ region: 'eu' }), cfg)).toThrowError(
      expect.objectContaining({ code: 'region' }),
    );
  });

  it('refuses more than five tags (the SDK maximum)', () => {
    const tags = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((k) => [k, k]));
    expect(() => createOptsFor(specOf({ tags }), cfg)).toThrowError(
      expect.objectContaining({ code: 'unsupported' }),
    );
  });

  it('refuses an egress plan it cannot represent', () => {
    expect(() =>
      createOptsFor(specOf({ egress: { mode: 'open', deny: ['x.example'], honoured: true } }), cfg),
    ).toThrowError(expect.objectContaining({ code: 'unsupported' }));
  });
});

describe('toProviderError', () => {
  const code = (e: unknown) => {
    const m = toProviderError(e);
    return [m.code, m.retryable] as const;
  };

  it('maps an API error code first', () => {
    expect(code(new MockApiError(410, 'snapshot_not_found'))).toEqual(['snapshot_expired', false]);
    expect(code(new MockApiError(422, 'sandbox_stopping'))).toEqual(['busy', true]);
    expect(code(new MockApiError(422, 'sandbox_snapshotting'))).toEqual(['busy', true]);
  });

  it('then the HTTP status', () => {
    expect(code(new MockApiError(401, 'x'))).toEqual(['auth', false]);
    expect(code(new MockApiError(403, 'x'))).toEqual(['auth', false]);
    expect(code(new MockApiError(404, 'x'))).toEqual(['not_found', false]);
    expect(code(new MockApiError(429, 'x'))).toEqual(['quota', true]);
    expect(code(new MockApiError(402, 'x'))).toEqual(['quota', false]);
    expect(code(new MockApiError(410, 'x'))).toEqual(['unavailable', true]);
    expect(code(new MockApiError(503, 'x'))).toEqual(['unavailable', true]);
  });

  it('a stream failure is retryable', () => {
    const e = Object.assign(new Error('stopped'), { name: 'StreamError', code: 'sandbox_stopped' });
    expect(code(e)).toEqual(['unavailable', true]);
  });

  it('passes a port error through and maps the rest to unknown', () => {
    const own = new SandboxProviderError('busy', true, 'x');
    expect(toProviderError(own)).toBe(own);
    expect(code('boom')).toEqual(['unknown', false]);
    expect(code(new Error('plain'))).toEqual(['unknown', false]);
  });
});

describe('hibernationOf', () => {
  it('running and pending are running; every other session state is a kept filesystem', () => {
    expect(hibernationOf('running')).toBe('running');
    expect(hibernationOf('pending')).toBe('running');
    for (const s of ['stopped', 'stopping', 'snapshotting', 'failed', 'aborted'] as const) {
      expect(hibernationOf(s)).toBe('hibernated');
    }
  });
});

describe('vercelCapabilities egressDeny (E1)', () => {
  it("declares egressDeny 'cidr', so a hostname deny downgrades at plan time", () => {
    const caps = vercelCapabilities({ plan: 'hobby' });
    expect(caps.egressDeny).toBe('cidr');
    const plan = egressPlan({ allow: ['*'], deny: ['x.com'] }, caps);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
  });
});
