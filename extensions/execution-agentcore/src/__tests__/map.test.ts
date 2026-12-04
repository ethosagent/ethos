import { spawnSync } from 'node:child_process';
import { egressPlan } from '@ethosagent/execution-sandbox';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  agentcoreCapabilities,
  checkEgress,
  decodeSessionName,
  encodeSessionName,
  outputOfResult,
  parseNetworkMode,
  parseWorkspaceMount,
  sessionTimeoutSeconds,
  shellCommand,
  toProviderError,
} from '../map';
import { MOUNT } from './helpers';

const refused = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof SandboxProviderError ? e : null;
  }
  return null;
};

describe('agentcoreCapabilities', () => {
  it('default: no hibernate, no stdin, onoff egress, 8 h TTL', () => {
    expect(agentcoreCapabilities({ region: 'us-east-1', mount: false })).toEqual({
      provider: 'agentcore',
      hibernate: 'none',
      resumeIdentity: 'same',
      snapshotTtlMs: null,
      snapshot: false,
      egress: 'onoff',
      egressDeny: 'none',
      egressLive: false,
      stdin: false,
      ports: 'none',
      fork: false,
      gpu: false,
      regions: ['us-east-1'],
      selfHosted: false,
      maxSessionMs: 28_800_000,
      idleBackstop: 'terminate',
      credentialProxy: false,
    });
  });

  it('with a mount: filesystem hibernate and a new identity on restore', () => {
    const c = agentcoreCapabilities({ region: undefined, mount: true });
    expect(c.hibernate).toBe('filesystem');
    expect(c.resumeIdentity).toBe('new');
    expect(c.regions).toBe('unpinnable');
    expect(c.snapshot).toBe(false);
  });
});

describe('checkEgress', () => {
  const block = { mode: 'block', honoured: true } as const;
  const open = { mode: 'open', honoured: true } as const;
  it('blocks only on a SANDBOX interpreter', () => {
    expect(checkEgress(block, 'SANDBOX')).toEqual({ narrower: false, unfiltered: false });
    expect(refused(() => checkEgress(block, 'PUBLIC'))?.code).toBe('unsupported');
    expect(refused(() => checkEgress(block, 'VPC'))?.code).toBe('unsupported');
  });
  it('open is refused on PUBLIC and VPC (no metadata floor), and runs narrower on SANDBOX', () => {
    expect(refused(() => checkEgress(open, 'PUBLIC'))?.message).toMatch(/metadata deny floor/);
    expect(refused(() => checkEgress(open, 'VPC'))?.code).toBe('unsupported');
    expect(checkEgress(open, 'SANDBOX')).toEqual({ narrower: true, unfiltered: false });
  });
  it('acceptUnfilteredEgress runs any plan on PUBLIC and VPC, reported unfiltered', () => {
    for (const mode of ['PUBLIC', 'VPC'] as const) {
      expect(checkEgress(block, mode, true)).toEqual({ narrower: false, unfiltered: true });
      expect(checkEgress(open, mode, true)).toEqual({ narrower: false, unfiltered: true });
    }
  });
  it('refuses an allowlist plan that reaches a SANDBOX interpreter', () => {
    const hosts = { mode: 'allowHosts', hosts: ['github.com'], honoured: true } as const;
    expect(refused(() => checkEgress(hosts, 'SANDBOX'))?.code).toBe('unsupported');
  });
  it('declares no egress control for PUBLIC and VPC interpreters', () => {
    expect(
      agentcoreCapabilities({ region: 'r', mount: false, networkMode: 'SANDBOX' }).egress,
    ).toBe('onoff');
    expect(agentcoreCapabilities({ region: 'r', mount: false, networkMode: 'PUBLIC' }).egress).toBe(
      'none',
    );
    expect(agentcoreCapabilities({ region: 'r', mount: false, networkMode: 'VPC' }).egress).toBe(
      'none',
    );
  });
});

describe('config parsing', () => {
  it('networkMode defaults to SANDBOX and is case-insensitive', () => {
    expect(parseNetworkMode(undefined)).toBe('SANDBOX');
    expect(parseNetworkMode('')).toBe('SANDBOX');
    expect(parseNetworkMode('public')).toBe('PUBLIC');
    expect(refused(() => parseNetworkMode('open'))?.code).toBe('unsupported');
  });
  it('workspaceMount: empty is none, a good value parses, bad values are refused', () => {
    expect(parseWorkspaceMount(undefined)).toBeUndefined();
    expect(parseWorkspaceMount('  ')).toBeUndefined();
    expect(parseWorkspaceMount(MOUNT)).toMatchObject({ kind: 'efs', mountPath: '/workspace' });
    expect(refused(() => parseWorkspaceMount('efs|arn:a|arn:b|/mnt/x'))?.message).toContain(
      '/workspace',
    );
    expect(refused(() => parseWorkspaceMount('nfs|arn:a|arn:b|/workspace'))?.code).toBe(
      'unsupported',
    );
    expect(refused(() => parseWorkspaceMount('efs|fs-1|arn:b|/workspace'))?.code).toBe(
      'unsupported',
    );
    expect(refused(() => parseWorkspaceMount('efs|arn:a'))?.code).toBe('unsupported');
  });
});

describe('sessionTimeoutSeconds', () => {
  it('is min(maxSession, backstop) in seconds, clamped to 60..28800', () => {
    expect(sessionTimeoutSeconds(600_000)).toBe(600);
    expect(sessionTimeoutSeconds(1_500)).toBe(60);
    expect(sessionTimeoutSeconds(0)).toBe(60);
    expect(sessionTimeoutSeconds(100 * 3_600_000)).toBe(28_800);
    expect(sessionTimeoutSeconds(61_001)).toBe(62);
  });
});

describe('session name tags', () => {
  it('round-trips, in the [A-Za-z0-9_] alphabet', () => {
    const tags = {
      'ethos.deployment': 'd~1-x_y',
      'ethos.workspace': '??>>~~--__',
      'ethos.row': 'é',
    };
    const name = encodeSessionName(tags);
    expect(name).toMatch(/^ethos_[A-Za-z0-9_]+$/);
    expect(decodeSessionName(name)).toEqual(tags);
  });
  it('does not decode a name it did not write', () => {
    expect(decodeSessionName(undefined)).toBeNull();
    expect(decodeSessionName('my-session')).toBeNull();
    expect(decodeSessionName('ethos_%%%')).toBeNull();
    expect(decodeSessionName(`ethos_${Buffer.from('[1]').toString('base64url')}`)).toBeNull();
  });
});

describe('shellCommand', () => {
  const run = (cmd: string, env: Record<string, string>, cwd: string) => {
    // The command is `bash -c '<script>'`; run it through a shell as the service would.
    const r = spawnSync('sh', ['-c', shellCommand(cmd, env, cwd)], { encoding: 'utf-8' });
    return { stdout: r.stdout, stderr: r.stderr, code: r.status };
  };

  it('passes env and cwd to the command, and quotes hostile values', () => {
    const env = { A: "it's", B: '$(echo pwned)', C: 'a b\n"c"' };
    const r = run('printf "%s|%s|%s|%s" "$A" "$B" "$C" "$(pwd)"', env, '/');
    expect(r.stdout).toBe('it\'s|$(echo pwned)|a b\n"c"|/');
  });
  it('propagates the exit code and fails on a missing cwd', () => {
    expect(run('exit 7', {}, '/tmp').code).toBe(7);
    expect(run('echo hi', {}, '/definitely/not/here').code).toBe(1);
  });
  it('refuses a bad variable name or a NUL before any call', () => {
    expect(refused(() => shellCommand('x', { 'A B': '1' }, '/'))?.code).toBe('unsupported');
    expect(refused(() => shellCommand('x', { 'A;rm': '1' }, '/'))?.code).toBe('unsupported');
    expect(refused(() => shellCommand('x', { A: 'a\0b' }, '/'))?.code).toBe('unsupported');
  });
});

describe('outputOfResult', () => {
  it('prefers structured output over text blocks', () => {
    expect(
      outputOfResult({
        content: [{ type: 'text', text: 'dup' }],
        structuredContent: { stdout: 'out', stderr: 'err', exitCode: 3 },
      }),
    ).toEqual({ stdout: 'out', stderr: 'err', exitCode: 3 });
  });
  it('falls back to text, and to exit 1 on isError', () => {
    expect(outputOfResult({ content: [{ type: 'text', text: 'hi' }] })).toEqual({ stdout: 'hi' });
    expect(outputOfResult({ content: [{ type: 'text', text: 'boom' }], isError: true })).toEqual({
      stderr: 'boom',
      exitCode: 1,
    });
    expect(outputOfResult({ structuredContent: { stdout: 'x' }, isError: true })).toEqual({
      stdout: 'x',
      exitCode: 1,
    });
  });
});

describe('toProviderError', () => {
  const err = (name: string, status?: number) =>
    Object.assign(new Error('m'), {
      name,
      ...(status ? { $metadata: { httpStatusCode: status } } : {}),
    });
  it.each([
    ['AccessDeniedException', 'auth', false],
    ['ExpiredTokenException', 'auth', false],
    ['UnrecognizedClientException', 'auth', false],
    ['ResourceNotFoundException', 'not_found', false],
    ['ThrottlingException', 'quota', true],
    ['ServiceQuotaExceededException', 'quota', false],
    ['ConflictException', 'busy', true],
    ['InternalServerException', 'unavailable', true],
    ['TimeoutError', 'unavailable', true],
    ['ValidationException', 'unknown', false],
  ])('%s -> %s (retryable %s)', (name, code, retryable) => {
    const e = toProviderError(err(name));
    expect([e.code, e.retryable]).toEqual([code, retryable]);
  });
  it('falls back to the HTTP status, then unknown', () => {
    expect(toProviderError(err('Weird', 503)).code).toBe('unavailable');
    expect(toProviderError(err('Weird', 403)).code).toBe('auth');
    expect(toProviderError(err('Weird')).code).toBe('unknown');
    expect(toProviderError('plain string').code).toBe('unknown');
  });
  it('keeps a SandboxProviderError as is', () => {
    const e = new SandboxProviderError('busy', true, 'x');
    expect(toProviderError(e)).toBe(e);
  });
});

describe('agentcoreCapabilities egressDeny (E1)', () => {
  it("declares egressDeny 'none', so a hostname deny downgrades at plan time", () => {
    const caps = agentcoreCapabilities({ region: undefined, mount: false });
    expect(caps.egressDeny).toBe('none');
    const plan = egressPlan({ allow: ['*'], deny: ['x.com'] }, caps);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
  });
});
