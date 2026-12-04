// Pure mappings (plan 08 Task 2.1): capabilities, the egress plan as Modal's network fields,
// create options, and the error map. No client, no network.
import {
  egressPlan,
  METADATA_DENY,
  overlapsMetadataFloor,
  parseV4,
} from '@ethosagent/execution-sandbox';
import { type EgressPlan, SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  CREATED_TAG,
  createOptsFor,
  MODAL_DEFAULT_REGISTRY_IMAGE,
  MODAL_DEFAULT_SNAPSHOT_TTL_MS,
  MODAL_MAX_RUN_MS,
  modalCapabilities,
  networkFor,
  toProviderError,
} from '../map';
import { specOf } from './helpers';

const plan = (p: Partial<EgressPlan> & Pick<EgressPlan, 'mode'>): EgressPlan => ({
  honoured: true,
  deny: [...METADATA_DENY],
  ...p,
});
const refusal = (fn: () => unknown): SandboxProviderError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SandboxProviderError) return e;
  }
  throw new Error('expected a SandboxProviderError');
};

describe('modalCapabilities', () => {
  it('declares what the adapter implements, no more', () => {
    expect(modalCapabilities({ snapshotTtlMs: MODAL_DEFAULT_SNAPSHOT_TTL_MS })).toEqual({
      provider: 'modal',
      hibernate: 'filesystem',
      resumeIdentity: 'new',
      snapshotTtlMs: 30 * 24 * 3_600_000,
      snapshot: true,
      egress: 'cidr+domain',
      egressDeny: 'cidr',
      egressLive: false,
      stdin: true,
      ports: 'none',
      fork: false,
      gpu: true,
      regions: 'operator',
      selfHosted: false,
      maxSessionMs: MODAL_MAX_RUN_MS,
      idleBackstop: 'terminate',
      credentialProxy: false,
    });
  });
});

/** Whether an IPv4 CIDR contains an IPv4 address. */
function cidrContains(cidr: string, ip: string): boolean {
  const range = parseV4(cidr);
  const at = parseV4(ip);
  return range !== null && at !== null && at.start >= range.start && at.start < range.end;
}

describe('networkFor (fails closed)', () => {
  it('block -> blockNetwork', () => {
    expect(networkFor({ mode: 'block', honoured: true })).toEqual({ blockNetwork: true });
    expect(networkFor({ mode: 'block', honoured: false, reason: 'x' })).toEqual({
      blockNetwork: true,
    });
  });

  it('allowHosts -> the domain allowlist only', () => {
    expect(networkFor(plan({ mode: 'allowHosts', hosts: ['github.com', '*.npmjs.org'] }))).toEqual({
      outboundDomainAllowlist: ['github.com', '*.npmjs.org'],
    });
  });

  it('allowCidrs -> the CIDR allowlist only', () => {
    expect(networkFor(plan({ mode: 'allowCidrs', cidrs: ['203.0.113.0/24'] }))).toEqual({
      outboundCidrAllowlist: ['203.0.113.0/24'],
    });
  });

  it('an empty allowlist blocks everything, never opens it', () => {
    expect(networkFor(plan({ mode: 'allowHosts', hosts: [] }))).toEqual({ blockNetwork: true });
    expect(networkFor(plan({ mode: 'allowCidrs', cidrs: [] }))).toEqual({ blockNetwork: true });
  });

  it('open -> the IPv4 space minus the metadata floor, as a CIDR allowlist', () => {
    const out = networkFor(plan({ mode: 'open', deny: [...METADATA_DENY] }));
    expect(out).not.toHaveProperty('blockNetwork');
    expect(out).not.toHaveProperty('outboundDomainAllowlist');
    const cidrs = out.outboundCidrAllowlist ?? [];
    expect(cidrs.length).toBeGreaterThan(10);
    // No allowed range touches the floor, and no IPv6 range is allowed at all (IPv6 stays blocked).
    for (const c of cidrs) {
      expect(overlapsMetadataFloor(c), c).toBe(false);
      expect(c.includes(':'), c).toBe(false);
    }
    // Ordinary public addresses are still inside what is allowed.
    const has = (ip: string) => cidrs.some((c) => cidrContains(c, ip));
    expect(has('1.1.1.1')).toBe(true);
    expect(has('140.82.112.3')).toBe(true);
    expect(has('169.254.169.254')).toBe(false);
  });

  it('open carves out an extra IPv4 deny, and needs none for an IPv6 one', () => {
    const cidrs =
      networkFor(plan({ mode: 'open', deny: ['203.0.113.0/24', '2001:db8::/32'] }))
        .outboundCidrAllowlist ?? [];
    expect(cidrs.some((c) => cidrContains(c, '203.0.113.7'))).toBe(false);
    expect(cidrs.some((c) => cidrContains(c, '203.0.114.1'))).toBe(true);
  });

  it('open with a hostname deny is refused: a CIDR allowlist cannot carve a name out', () => {
    const e = refusal(() => networkFor(plan({ mode: 'open', deny: ['evil.example'] })));
    expect(e.code).toBe('unsupported');
    expect(e.message).toContain('evil.example');
  });

  it('the metadata floor stays closed: an allowed CIDR that overlaps it is refused', () => {
    for (const cidr of ['169.254.0.0/16', '0.0.0.0/0', '::/0', '100.64.0.0/10']) {
      expect(refusal(() => networkFor(plan({ mode: 'allowCidrs', cidrs: [cidr] }))).code).toBe(
        'unsupported',
      );
    }
  });

  it('refuses a deny entry beyond the floor, which an allowlist cannot carve out', () => {
    expect(
      refusal(() =>
        networkFor(
          plan({ mode: 'allowCidrs', cidrs: ['203.0.113.0/24'], deny: ['203.0.113.7/32'] }),
        ),
      ).code,
    ).toBe('unsupported');
  });

  it('refuses hosts and CIDRs together (combination semantics unverified)', () => {
    expect(
      refusal(() =>
        networkFor(plan({ mode: 'allowHosts', hosts: ['github.com'], cidrs: ['203.0.113.0/24'] })),
      ).code,
    ).toBe('unsupported');
  });
});

describe('createOptsFor', () => {
  const NOW = 1_700_000_000_000;

  it('maps the spec; never an env or secrets key', () => {
    const opts = createOptsFor(specOf(), { now: NOW });
    expect(opts).toEqual({
      image: { registry: MODAL_DEFAULT_REGISTRY_IMAGE, withTools: true },
      cpu: 1,
      memoryMiB: 4096,
      timeoutMs: MODAL_MAX_RUN_MS,
      idleTimeoutMs: 600_000,
      tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1', [CREATED_TAG]: String(NOW) },
      blockNetwork: true,
    });
    expect(Object.keys(opts)).not.toContain('env');
    expect(Object.keys(opts)).not.toContain('secrets');
  });

  it('image precedence: seed snapshot, then providers.modal.template, then the deployment template', () => {
    expect(
      createOptsFor(specOf({ fromSnapshot: 'im-1' }), { template: 'x:1', now: NOW }).image,
    ).toEqual({ imageId: 'im-1' });
    expect(createOptsFor(specOf({ template: 'y:2' }), { template: 'x:1', now: NOW }).image).toEqual(
      {
        registry: 'x:1',
        withTools: false,
      },
    );
    expect(createOptsFor(specOf({ template: 'y:2' }), { now: NOW }).image).toEqual({
      registry: 'y:2',
      withTools: false,
    });
  });

  it('passes a region pin and a gpu through verbatim', () => {
    const opts = createOptsFor(specOf({ region: 'us-east' }), { gpu: 'A100:2', now: NOW });
    expect(opts.regions).toEqual(['us-east']);
    expect(opts.gpu).toBe('A100:2');
  });

  it('converts vCPUs to physical cores', () => {
    expect(createOptsFor(specOf({ cpu: 4 }), { now: NOW }).cpu).toBe(2);
  });
});

describe('toProviderError', () => {
  const named = (name: string, message = 'm', code?: number) =>
    Object.assign(new Error(message), { name, ...(code !== undefined ? { code } : {}) });

  it.each([
    ['NotFoundError', undefined, 'not_found', false],
    ['SandboxFilesystemNotFoundError', undefined, 'not_found', false],
    ['ResourceExhaustedError', undefined, 'quota', true],
    ['ConflictError', undefined, 'busy', true],
    ['InvalidError', undefined, 'unsupported', false],
    ['TimeoutError', undefined, 'unavailable', true],
    ['ClientError', 16, 'auth', false],
    ['ClientError', 7, 'auth', false],
    ['ClientError', 5, 'not_found', false],
    ['ClientError', 8, 'quota', true],
    ['ClientError', 14, 'unavailable', true],
    ['ClientError', 13, 'unknown', false],
    ['Error', undefined, 'unknown', false],
  ] as const)('%s (%s) -> %s', (name, code, expected, retryable) => {
    const e = toProviderError(named(name, 'boom', code));
    expect(e.code).toBe(expected);
    expect(e.retryable).toBe(retryable);
  });

  it('keeps an existing SandboxProviderError and wraps a non-error', () => {
    const own = new SandboxProviderError('quota', true, 'x');
    expect(toProviderError(own)).toBe(own);
    expect(toProviderError('plain').code).toBe('unknown');
  });
});

describe('modalCapabilities egressDeny (E1)', () => {
  it("declares egressDeny 'cidr', so a hostname deny downgrades at plan time", () => {
    const caps = modalCapabilities({ snapshotTtlMs: 1 });
    expect(caps.egressDeny).toBe('cidr');
    const plan = egressPlan({ allow: ['*'], deny: ['x.com'] }, caps);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
  });
});
