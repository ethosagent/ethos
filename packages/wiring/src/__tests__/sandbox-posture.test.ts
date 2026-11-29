// Plan 08 Task 0.11 — the sandbox arm of `resolveExecutionPosture` (Tier 0,
// G-EXEC). A sandbox posture runs in a provider's box or is refused; it never
// falls back to the host.
import type {
  Constitution,
  ExecutionPosture,
  PersonalityConfig,
  SandboxCapabilities,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { resolveExecRefusal } from '../exec-refusal';
import {
  type ContainerizedDetectionInput,
  memoEgressPlan,
  resolveExecutionPosture,
  type SandboxPostureInput,
} from '../resolve-execution-posture';

const NOT_CONTAINERIZED: ContainerizedDetectionInput = {
  env: {},
  fileExists: () => false,
  readFile: () => null,
};

function p(extra: Partial<PersonalityConfig> & Record<string, unknown> = {}): PersonalityConfig {
  return { id: 'engineer', name: 'engineer', toolset: ['terminal'], ...extra } as never;
}

const CAPS = {
  provider: 'fake',
  egress: 'domain',
  regions: ['us-east-1'],
} as unknown as SandboxCapabilities;

function sandbox(over: Partial<SandboxPostureInput> = {}): SandboxPostureInput {
  return {
    remote: 'ssh',
    for: {},
    known: (n) => n === 'fake' || n === 'pinless',
    capabilitiesOf: (n) =>
      n === 'fake' ? CAPS : n === 'pinless' ? { ...CAPS, regions: 'unpinnable' } : undefined,
    sandboxAvailable: () => true,
    ...over,
  };
}

const resolve = (personality: PersonalityConfig, s?: SandboxPostureInput, c?: Constitution) =>
  resolveExecutionPosture({
    personality,
    containerized: NOT_CONTAINERIZED,
    sshConfigured: true,
    sshTarget: 'u@h:22',
    ...(s ? { sandbox: s } : {}),
    ...(c ? { constitution: c } : {}),
  });

describe('sandbox posture — precedence', () => {
  it('requirement none wins over for.<id>', () => {
    expect(resolve(p({ execution: 'none' }), sandbox({ for: { engineer: 'fake' } })).backend).toBe(
      'none',
    );
  });

  it('for.<id> routes the personality to that provider', () => {
    const posture = resolve(p(), sandbox({ for: { engineer: 'fake' } }));
    expect(posture.backend).toBe('sandbox');
    expect(posture.sandboxProvider).toBe('fake');
    expect(posture.sandboxRefused).toBeUndefined();
  });

  it('requirement remote + execution.remote: sandbox → the default provider', () => {
    const posture = resolve(
      p({ execution: 'remote' }),
      sandbox({ remote: 'sandbox', provider: 'fake' }),
    );
    expect(posture.backend).toBe('sandbox');
    expect(posture.sandboxProvider).toBe('fake');
  });

  it('requirement remote with the default execution.remote stays ssh', () => {
    expect(resolve(p({ execution: 'remote' }), sandbox({ provider: 'fake' })).backend).toBe('ssh');
  });

  it('without for.<id> or a remote requirement the docker/local rule applies', () => {
    expect(resolve(p(), sandbox({ provider: 'fake' })).backend).toBe('docker');
    expect(resolve(p(), undefined).backend).toBe('docker');
  });
});

describe('sandbox posture — refusals', () => {
  it('unconfigured: remote: sandbox with no provider', () => {
    const posture = resolve(p({ execution: 'remote' }), sandbox({ remote: 'sandbox' }));
    expect(posture.backend).toBe('sandbox');
    expect(posture.sandboxRefused?.reason).toBe('unconfigured');
  });

  it('provider-unknown: a provider the registry does not have', () => {
    const posture = resolve(p(), sandbox({ for: { engineer: 'e2b' } }));
    expect(posture.sandboxRefused?.reason).toBe('provider-unknown');
    expect(posture.sandboxRefused?.message).toContain('e2b');
  });

  it('credentials-missing: decided by sandboxAvailable, never by dialling', () => {
    const asked: string[] = [];
    const posture = resolve(
      p(),
      sandbox({
        for: { engineer: 'fake' },
        sandboxAvailable: (n) => {
          asked.push(n);
          return false;
        },
      }),
    );
    expect(posture.sandboxRefused?.reason).toBe('credentials-missing');
    expect(asked).toEqual(['fake']);
  });

  it('region-unsupported: a region on an unpinnable provider, or one it does not list', () => {
    expect(
      resolve(p(), sandbox({ for: { engineer: 'pinless' }, region: 'us-east-1' })).sandboxRefused
        ?.reason,
    ).toBe('region-unsupported');
    expect(
      resolve(p(), sandbox({ for: { engineer: 'fake' }, region: 'eu-west-1' })).sandboxRefused
        ?.reason,
    ).toBe('region-unsupported');
    const ok = resolve(p(), sandbox({ for: { engineer: 'fake' }, region: 'us-east-1' }));
    expect(ok.sandboxRefused).toBeUndefined();
    expect(ok.sandboxRegion).toBe('us-east-1');
  });
});

describe('sandbox posture — never the host', () => {
  it('is allowed under requireSandbox / forbidLocal (O1 yes)', () => {
    const posture = resolve(p(), sandbox({ for: { engineer: 'fake' } }), {
      execution: { requireSandbox: true, forbidLocal: true },
    } as Constitution);
    expect(posture.backend).toBe('sandbox');
    expect(posture.sandboxRefused).toBeUndefined();
    expect(posture.sshRefused).toBeUndefined();
  });

  it('never carries hostFallback, mounts or an ssh target, even refused', () => {
    for (const s of [sandbox({ for: { engineer: 'fake' } }), sandbox({ for: { engineer: 'x' } })]) {
      const posture = resolve(p(), s);
      expect(posture.hostFallback).toBeUndefined();
      expect(posture.mounts).toEqual([]);
      expect(posture.sshTarget).toBeUndefined();
      expect(posture.dockerAbsent).toBeUndefined();
    }
  });

  it('sets the egress summary from safety.network on this provider', () => {
    const open = resolve(
      p({ safety: { network: { allow: ['github.com'] } } }),
      sandbox({ for: { engineer: 'fake' } }),
    );
    expect(open.egress).toMatchObject({ mode: 'allowHosts', honoured: true });
    const silent = resolve(p(), sandbox({ for: { engineer: 'fake' } }));
    expect(silent.egress?.mode).toBe('block');
  });
});

describe('memoEgressPlan — one plan per (policy, capabilities, ceiling)', () => {
  it('reuses the plan for the same three inputs and recomputes when any differs', () => {
    const net = { allow: ['github.com'] };
    const allow = ['github.com'];
    const a = memoEgressPlan(net, CAPS, allow);
    expect(memoEgressPlan(net, CAPS, allow)).toBe(a);
    expect(memoEgressPlan(undefined, CAPS, undefined)).toBe(
      memoEgressPlan(undefined, CAPS, undefined),
    );
    expect(memoEgressPlan({ allow: ['github.com'] }, CAPS, allow)).not.toBe(a);
    expect(memoEgressPlan(net, { ...CAPS }, allow)).not.toBe(a);
    expect(memoEgressPlan(net, CAPS, ['npmjs.org'])).not.toBe(a);
    expect(memoEgressPlan(net, CAPS, ['npmjs.org']).mode).toBe('block');
  });
});

describe('resolveExecRefusal — fails closed', () => {
  it('refuses an unwired posture whose backend it does not know', () => {
    const future = { backend: 'firecracker', mounts: [] } as unknown as ExecutionPosture;
    expect(resolveExecRefusal(future, false).forbidden).toBe(true);
    expect(resolveExecRefusal(future, true).forbidden).toBe(false);
    expect(resolveExecRefusal({ backend: 'local', mounts: [] } as never, false).forbidden).toBe(
      false,
    );
  });
});
