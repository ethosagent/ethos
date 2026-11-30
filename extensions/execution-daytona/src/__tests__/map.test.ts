// The pure Daytona mappings (plan 08 Task 2.2): spec -> create params, egress plan -> network
// params, SandboxState -> status, SDK error -> SandboxProviderError, capabilities.
import { egressPlan, METADATA_DENY, parseV4 } from '@ethosagent/execution-sandbox';
import { SandboxProviderError, type SandboxSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createOptsFor,
  DAYTONA_REGIONS,
  daytonaCapabilities,
  minutesFor,
  networkFor,
  pausedState,
  statusOf,
  toProviderError,
} from '../map';

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  workspaceKey: 'goal:g1',
  template: 'my-snap',
  cpu: 2,
  memoryMb: 4096,
  egress: { mode: 'block', honoured: true },
  tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
  backstopIdleMs: 600_000,
  ...over,
});

const refused = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return null;
};

describe('daytonaCapabilities', () => {
  it('declares the plan 08 Task 2.2 values', () => {
    expect(daytonaCapabilities({ memory: false })).toEqual({
      provider: 'daytona',
      hibernate: 'filesystem',
      resumeIdentity: 'same',
      snapshotTtlMs: null,
      snapshot: true,
      egress: 'cidr',
      egressDeny: 'cidr',
      egressLive: false,
      stdin: false,
      ports: 'none',
      fork: false,
      gpu: false,
      regions: ['us', 'eu'],
      selfHosted: false,
      maxSessionMs: null,
      idleBackstop: 'stop',
      credentialProxy: false,
    });
  });

  it('the memory opt-in pauses, and its backstop is a pause', () => {
    expect(daytonaCapabilities({ memory: true })).toMatchObject({
      hibernate: 'memory',
      idleBackstop: 'pause',
    });
  });
});

describe('createOptsFor', () => {
  it('maps snapshot, labels, backstop as autoStopInterval, never auto-delete', () => {
    const { opts } = createOptsFor(spec(), { memory: false });
    expect(opts).toEqual({
      snapshot: 'my-snap',
      labels: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
      autoStopInterval: 10,
      autoDeleteInterval: -1,
      networkBlockAll: true,
    });
    // autoArchiveInterval stays at Daytona's default: the port carries no retention.
    expect(Object.keys(opts)).not.toContain('autoArchiveInterval');
  });

  it('memory: the backstop is autoPauseInterval and auto-stop is disabled (at most one is set)', () => {
    const { opts } = createOptsFor(spec(), { memory: true });
    expect(opts).toMatchObject({ autoPauseInterval: 10, autoStopInterval: 0 });
  });

  it('rounds the backstop up to whole minutes, never to 0 (0 disables it)', () => {
    expect(minutesFor(1)).toBe(1);
    expect(minutesFor(61_000)).toBe(2);
    expect(
      createOptsFor(spec({ backstopIdleMs: 1 }), { memory: false }).opts.autoStopInterval,
    ).toBe(1);
  });

  it('never carries envVars, secrets or volumes, whatever the spec holds', () => {
    const { opts } = createOptsFor(spec(), { memory: false });
    expect(JSON.stringify(opts)).not.toMatch(/env|secret|volume/i);
  });

  it("the placeholder template 'default' leaves the account's default snapshot", () => {
    expect('snapshot' in createOptsFor(spec({ template: 'default' }), { memory: false }).opts).toBe(
      false,
    );
  });

  it('a seed snapshot is the create source, over any template', () => {
    expect(
      createOptsFor(spec({ fromSnapshot: 'ethos-seed-1' }), { memory: false }).opts.snapshot,
    ).toBe('ethos-seed-1');
  });

  it('the region is the spec pin, else the configured target; both must be a known region', () => {
    expect(createOptsFor(spec({ region: 'eu' }), { memory: false }).opts.target).toBe('eu');
    expect(createOptsFor(spec(), { memory: false, target: 'us' }).opts.target).toBe('us');
    expect(createOptsFor(spec({ region: 'eu' }), { memory: false, target: 'us' }).opts.target).toBe(
      'eu',
    );
    expect('target' in createOptsFor(spec(), { memory: false }).opts).toBe(false);
    for (const bad of [{ region: 'mars' }]) {
      expect(refused(() => createOptsFor(spec(bad), { memory: false }))).toMatchObject({
        code: 'region',
        retryable: false,
      });
    }
    expect(refused(() => createOptsFor(spec(), { memory: false, target: 'mars' }))).toBeInstanceOf(
      SandboxProviderError,
    );
    expect(DAYTONA_REGIONS).toEqual(['us', 'eu']);
  });
});

describe('networkFor', () => {
  it('block is networkBlockAll', () => {
    expect(networkFor({ mode: 'block', honoured: true })).toEqual({
      opts: { networkBlockAll: true },
    });
  });

  it('allowCidrs is an allow list, normalised and comma-joined, with the floor subtracted', () => {
    const m = networkFor({ mode: 'allowCidrs', cidrs: ['10.0.0.0/8', '1.2.3.4'], honoured: true });
    expect(m.opts.networkBlockAll).toBeUndefined();
    expect(m.opts.networkAllowList?.split(',')).toEqual(['1.2.3.4/32', '10.0.0.0/8']);
  });

  it('open with the metadata floor allows everything but the floor', () => {
    const m = networkFor({ mode: 'open', honoured: true, deny: [...METADATA_DENY] });
    const listed = (m.opts.networkAllowList ?? '').split(',').map((c) => parseV4(c));
    expect(listed.length).toBeGreaterThan(1);
    for (const probe of ['169.254.169.254', '169.254.0.1', '100.100.100.200']) {
      const ip = parseV4(probe);
      expect(listed.some((r) => r && ip && r.start <= ip.start && ip.start < r.end)).toBe(false);
    }
    for (const probe of ['8.8.8.8', '1.1.1.1', '10.0.0.1', '169.253.255.255', '169.255.0.0']) {
      const ip = parseV4(probe);
      expect(listed.some((r) => r && ip && r.start <= ip.start && ip.start < r.end)).toBe(true);
    }
  });

  it('open, floor or not, always subtracts the floor (even if the plan forgot it)', () => {
    const m = networkFor({ mode: 'open', honoured: true });
    const ip = parseV4('169.254.169.254');
    const listed = (m.opts.networkAllowList ?? '').split(',').map((c) => parseV4(c));
    expect(listed.some((r) => r && ip && r.start <= ip.start && ip.start < r.end)).toBe(false);
  });

  it('an allow overlapping the floor, or an IPv6 / hostname entry, is refused as unsupported (E1)', () => {
    for (const plan of [
      { mode: 'allowCidrs' as const, cidrs: ['169.254.0.0/16'], honoured: true },
      { mode: 'allowCidrs' as const, cidrs: ['0.0.0.0/0'], honoured: true },
      { mode: 'allowCidrs' as const, cidrs: ['2001:db8::/32'], honoured: true },
      { mode: 'allowHosts' as const, hosts: ['github.com'], honoured: true },
    ]) {
      expect(() => networkFor(plan)).toThrow(
        expect.objectContaining({
          name: 'SandboxProviderError',
          code: 'unsupported',
          retryable: false,
        }),
      );
    }
  });

  it('the refusal names the entry and the provider', () => {
    expect(() =>
      networkFor({ mode: 'allowCidrs', cidrs: ['2001:db8::/32'], honoured: true }),
    ).toThrow(/Daytona.*2001:db8::\/32/);
  });

  it('an empty allowlist blocks everything', () => {
    expect(networkFor({ mode: 'allowCidrs', cidrs: [], honoured: true }).opts).toEqual({
      networkBlockAll: true,
    });
  });
});

describe('networkFor over egressPlan: the metadata floor stays closed', () => {
  const reaches = (list: string | undefined, ip: string): boolean => {
    const addr = parseV4(ip);
    return (list ?? '').split(',').some((c) => {
      const r = parseV4(c);
      return r && addr && r.start <= addr.start && addr.start < r.end;
    });
  };

  it.each([
    ['no policy', undefined],
    ['open', { allow: ['*'] }],
    ['a CIDR allow', { allow: ['10.0.0.0/8'] }],
    ['a floor-overlapping allow', { allow: ['169.254.0.0/16'] }],
    ['a hostname allow', { allow: ['github.com'] }],
  ])('%s never reaches 169.254.169.254', (_name, policy) => {
    const plan = egressPlan(policy, daytonaCapabilities({ memory: false }));
    const m = networkFor(plan);
    expect(reaches(m.opts.networkAllowList, '169.254.169.254')).toBe(false);
    expect(reaches(m.opts.networkAllowList, '100.100.100.200')).toBe(false);
  });

  it('a hostname allowlist is refused by egressPlan itself (egress cidr), honoured: false', () => {
    const plan = egressPlan({ allow: ['github.com'] }, daytonaCapabilities({ memory: false }));
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(networkFor(plan).opts).toEqual({ networkBlockAll: true });
  });
});

describe('statusOf', () => {
  it.each([
    ['started', 'running'],
    ['starting', 'running'],
    ['resuming', 'running'],
    ['stopped', 'hibernated'],
    ['archived', 'hibernated'],
    ['paused', 'hibernated'],
    ['pausing', 'hibernated'],
    ['destroyed', 'gone'],
    ['destroying', 'gone'],
  ])('%s is %s', (state, want) => {
    expect(statusOf(state)).toBe(want);
  });

  it.each(['error', 'build_failed', 'unknown', 'mystery', undefined])(
    '%s is refused as unavailable, never reported as gone',
    (state) => {
      expect(refused(() => statusOf(state))).toMatchObject({ code: 'unavailable' });
    },
  );

  it('only paused and pausing are frozen with memory', () => {
    expect(pausedState('paused')).toBe(true);
    expect(pausedState('stopped')).toBe(false);
    expect(pausedState('archived')).toBe(false);
  });
});

describe('toProviderError', () => {
  const sdkErr = (name: string, statusCode?: number) =>
    Object.assign(new Error('boom'), { name, ...(statusCode ? { statusCode } : {}) });

  it.each([
    ['DaytonaAuthenticationError', undefined, 'auth', false],
    ['DaytonaNotFoundError', undefined, 'not_found', false],
    ['DaytonaFileNotFoundError', undefined, 'not_found', false],
    ['DaytonaConflictError', undefined, 'busy', true],
    ['DaytonaRateLimitError', undefined, 'quota', true],
    ['DaytonaTimeoutError', undefined, 'unavailable', true],
    ['DaytonaConnectionError', undefined, 'unavailable', true],
    ['SomethingElse', 401, 'auth', false],
    ['SomethingElse', 404, 'not_found', false],
    ['SomethingElse', 429, 'quota', true],
    ['SomethingElse', 503, 'unavailable', true],
    ['SomethingElse', undefined, 'unknown', false],
  ] as const)('%s (%s) is %s, retryable %s', (name, status, code, retryable) => {
    expect(toProviderError(sdkErr(name, status))).toMatchObject({ code, retryable });
  });

  it('passes a SandboxProviderError through and wraps a non-error as unknown', () => {
    const own = new SandboxProviderError('busy', true, 'x');
    expect(toProviderError(own)).toBe(own);
    expect(toProviderError('plain string')).toMatchObject({ code: 'unknown' });
  });
});

describe('daytonaCapabilities egressDeny', () => {
  it("declares egressDeny 'cidr': a hostname deny downgrades at plan time, honoured: false", () => {
    const caps = daytonaCapabilities({ memory: false });
    expect(caps.egressDeny).toBe('cidr');
    const plan = egressPlan({ allow: ['*'], deny: ['x.com'] }, caps);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(plan.reason).toMatch(/x\.com/);
  });
});
