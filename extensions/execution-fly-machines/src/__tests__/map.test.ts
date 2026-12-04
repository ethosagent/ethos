import { egressPlan } from '@ethosagent/execution-sandbox';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createFlyMachinesSandboxProvider, FLY_MACHINES_MANIFEST } from '../index';
import {
  assertEgress,
  execCommand,
  FlyApiError,
  flyCapabilities,
  guestFor,
  portState,
  regionFor,
  toProviderError,
} from '../map';
import { memorySecrets, silentLogger, specOf } from './helpers';

describe('capabilities', () => {
  it('declares what the docs support and no more', () => {
    expect(flyCapabilities()).toEqual({
      provider: 'fly-machines',
      hibernate: 'memory',
      resumeIdentity: 'same',
      snapshotTtlMs: null,
      snapshot: false,
      egress: 'none',
      egressDeny: 'none',
      egressLive: false,
      stdin: true,
      ports: 'none',
      fork: false,
      gpu: false,
      regions: 'operator',
      selfHosted: false,
      maxSessionMs: null,
      idleBackstop: 'none',
      credentialProxy: false,
    });
  });

  it('is not offered in Settings until the live exec spike has run', () => {
    expect(FLY_MACHINES_MANIFEST.offeredInSettings).toBe(false);
  });
});

describe('egress', () => {
  it('refuses every plan, block included, without the opt-in', () => {
    for (const plan of [
      { mode: 'open', honoured: true },
      { mode: 'block', honoured: false },
      { mode: 'allowHosts', hosts: ['github.com'], honoured: false },
    ] as const) {
      expect(() => assertEgress(plan)).toThrow(SandboxProviderError);
      expect(() => assertEgress(plan)).toThrow(/acceptUnfilteredEgress/);
    }
  });
  it('runs any plan once acceptUnfilteredEgress is set', () => {
    expect(() => assertEgress({ mode: 'block', honoured: false }, true)).not.toThrow();
    expect(() => assertEgress({ mode: 'open', honoured: true }, true)).not.toThrow();
  });
});

describe('guestFor', () => {
  it('rounds memory to 256 and keeps it within 256..2048 per CPU', () => {
    expect(guestFor({ cpu: 1, memoryMb: 1000 })).toEqual({
      cpu_kind: 'shared',
      cpus: 1,
      memory_mb: 1024,
    });
    expect(guestFor({ cpu: 1, memoryMb: 9000 }).memory_mb).toBe(2048);
    expect(guestFor({ cpu: 3, memoryMb: 256 })).toEqual({
      cpu_kind: 'shared',
      cpus: 4,
      memory_mb: 1024,
    });
  });
  it('refuses more CPUs than shared offers', () => {
    expect(() => guestFor({ cpu: 16, memoryMb: 1024 })).toThrow(/up to 8/);
  });
});

describe('regionFor', () => {
  it('refuses a pin that conflicts with the configured region', () => {
    expect(() => regionFor({ region: 'fra' }, 'iad')).toThrow(/pinned/);
    expect(regionFor({}, 'iad')).toBe('iad');
    expect(regionFor({ region: 'fra' }, undefined)).toBe('fra');
  });
});

describe('portState', () => {
  it('maps documented states and refuses an unknown one', () => {
    expect(portState('started')).toBe('running');
    expect(portState('suspended')).toBe('hibernated');
    expect(portState('destroyed')).toBe('gone');
    expect(() => portState('exploded')).toThrow(/unknown state/);
  });
});

describe('execCommand', () => {
  it('passes env as env arguments and refuses a bad variable name', () => {
    expect(execCommand('ls', '/w', { A: '1' }).slice(0, 2)).toEqual(['env', 'A=1']);
    expect(execCommand('ls', '/w', {})[0]).toBe('sh');
    expect(() => execCommand('ls', '/w', { 'A=B': '1' })).toThrow(SandboxProviderError);
  });
});

describe('toProviderError', () => {
  it.each([
    [401, undefined, 'auth', false],
    [404, undefined, 'not_found', false],
    [409, undefined, 'busy', true],
    [429, undefined, 'quota', true],
    [503, undefined, 'unavailable', true],
    [0, undefined, 'unavailable', true],
    [412, undefined, 'unavailable', false],
    [422, 'insufficient_capacity', 'unavailable', true],
    [413, 'exec_output_too_large', 'unsupported', false],
    [400, undefined, 'unknown', false],
  ] as const)('%s %s -> %s', (status, flyCode, code, retryable) => {
    expect(toProviderError(new FlyApiError(status, 'x', flyCode))).toMatchObject({
      code,
      retryable,
    });
  });
});

describe('factory', () => {
  const secrets = memorySecrets();
  it('is unavailable without the app key or the token, and never dials', async () => {
    const noFetch = () => {
      throw new Error('must not be called');
    };
    const noApp = createFlyMachinesSandboxProvider(
      { config: {}, secrets, logger: silentLogger },
      { fetch: noFetch as never },
    );
    expect(await noApp.isAvailable()).toBe(false);
    const noToken = createFlyMachinesSandboxProvider(
      { config: { app: 'a', acceptUnfilteredEgress: 'true' }, secrets, logger: silentLogger },
      { fetch: noFetch as never },
    );
    expect(await noToken.isAvailable()).toBe(false);
    await expect(noToken.create(specOf())).rejects.toMatchObject({ code: 'auth' });
  });
  it('refuses a bad volumeSizeGb', async () => {
    const p = createFlyMachinesSandboxProvider(
      { config: { app: 'a', volumeSizeGb: '0' }, secrets, logger: silentLogger },
      { fetch: (() => undefined) as never },
    );
    expect(await p.isAvailable()).toBe(false);
  });
});

describe('flyCapabilities egressDeny (E1)', () => {
  it("declares egressDeny 'none', so a hostname deny downgrades at plan time", () => {
    const caps = flyCapabilities();
    expect(caps.egressDeny).toBe('none');
    const plan = egressPlan({ allow: ['*'], deny: ['x.com'] }, caps);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
  });
});
