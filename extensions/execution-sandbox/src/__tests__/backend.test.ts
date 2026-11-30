import { runExecutionConformance } from '@ethosagent/core';
import type { ExecOpts, ExecutionBackend, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { SandboxExecutionBackend } from '../backend';
import { SandboxSecretMissingError, SandboxWorkspaceRequiredError } from '../errors';
import { FILESYSTEM_RESTORE_NOTE } from '../restore-note';
import { collectExec } from '../testing';
import { lifecycleCalls, setup } from './manager-helpers';

const TOKEN = 'ghp_bound_secret_value';

function resolver(values: Record<string, string>): SecretsResolver {
  return {
    get: async (ref) => values[ref] ?? null,
    set: async () => undefined,
    delete: async () => undefined,
    list: async () => Object.keys(values),
  };
}

function backendFor(
  fakeMode: 'memory' | 'filesystem' = 'memory',
  env: Record<string, string> = {},
) {
  const s = setup({ mode: fakeMode });
  const backend = new SandboxExecutionBackend({
    manager: s.manager,
    env,
    secrets: resolver({ 'execution/sandbox/github_token': TOKEN }),
  });
  return { ...s, backend };
}

const run = (b: ExecutionBackend, cmd: string, opts: ExecOpts = {}) =>
  collectExec(b.exec(cmd, { workspaceKey: 'goal:g1', ...opts }));

describe('SandboxExecutionBackend', () => {
  it('refuses an exec without workspaceKey; never a default shared box', async () => {
    const { backend, fake } = backendFor();
    await expect(collectExec(backend.exec('echo hi', {}))).rejects.toBeInstanceOf(
      SandboxWorkspaceRequiredError,
    );
    expect(fake.calls).toEqual([]);
  });

  it('merges bound secrets into that exec only and scrubs them from output', async () => {
    const { backend, fake } = backendFor('memory', {
      GITHUB_TOKEN: 'execution/sandbox/github_token',
    });
    const out = await run(backend, 'echo "t=$GITHUB_TOKEN x=$OTHER"', { env: { OTHER: 'o' } });
    expect(out.stdout).toBe('t=‹secret:GITHUB_TOKEN› x=o\n');
    const exec = fake.calls.find((c) => c.method === 'exec');
    expect((exec?.args[2] as { env: Record<string, string> } | undefined)?.env).toEqual({
      OTHER: 'o',
      GITHUB_TOKEN: TOKEN,
    });
    const create = fake.calls.find((c) => c.method === 'create');
    expect(JSON.stringify(create?.args)).not.toContain(TOKEN);
  });

  it('a missing secret ref refuses, naming the ref and never a value', async () => {
    const s = setup();
    const backend = new SandboxExecutionBackend({
      manager: s.manager,
      env: { NPM_TOKEN: 'execution/sandbox/npm_token' },
      secrets: resolver({}),
    });
    const err = await run(backend, 'echo hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxSecretMissingError);
    expect(String((err as Error).message)).toContain('execution/sandbox/npm_token');
    expect(s.fake.calls).toEqual([]);
  });

  it('prefixes the restore note once after a filesystem restore', async () => {
    const { backend, manager } = backendFor('filesystem');
    await run(backend, 'echo one');
    await manager.hibernate('goal:g1', 'idle');
    const first = await run(backend, 'echo two');
    expect(first.stdout).toBe(`${FILESYSTEM_RESTORE_NOTE}\ntwo\n`);
    expect((await run(backend, 'echo three')).stdout).toBe('three\n');
  });

  it('mountsFor is empty; spawnSession delegates and its dispose is a no-op', async () => {
    const { backend, fake } = backendFor();
    expect(backend.mountsFor({ id: 'engineer' } as never)).toEqual([]);
    const session = backend.spawnSession('engineer');
    expect(session.personalityId).toBe('engineer');
    const out = await collectExec(session.exec('echo s', { workspaceKey: 'session:x' }));
    expect(out.stdout).toBe('s\n');
    await session.dispose();
    expect(lifecycleCalls(fake).map((c) => c.method)).toEqual(['create']);
  });

  it('dispose hibernates every held box and destroys none', async () => {
    const { backend, fake, ledger } = backendFor();
    await run(backend, 'echo a');
    await run(backend, 'echo b', { workspaceKey: 'session:s' });
    await backend.dispose();
    expect(fake.calls.some((c) => c.method === 'destroy')).toBe(false);
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
    expect(ledger.getByKey('session:s')?.state).toBe('hibernated');
  });

  it('attest() is honest: only host-mount and docker-socket freedom, plus egress per plan', () => {
    const { backend } = backendFor();
    expect(backend.attest()).toEqual({
      readonlyRootFs: false,
      noHostMounts: true,
      egressControlled: true,
      noDockerSocket: true,
      nonRoot: false,
      noPrivileged: false,
      noCapAdd: false,
      capDropAll: false,
      noNewPrivs: false,
    });
    const open = setup(
      {},
      {
        spec: {
          template: 't',
          cpu: 1,
          memoryMb: 512,
          backstopIdleMs: 1,
          egress: { mode: 'open', honoured: true },
        },
      },
    );
    expect(new SandboxExecutionBackend({ manager: open.manager }).attest().egressControlled).toBe(
      false,
    );
  });
});

describe('SandboxExecutionBackend — egress per personality (D15)', () => {
  it("creates the box with the exec personality's egress plan from egressFor", async () => {
    const s = setup();
    const seen: Array<string | undefined> = [];
    const backend = new SandboxExecutionBackend({
      manager: s.manager,
      egressFor: (p) => {
        seen.push(p?.id);
        return { mode: 'allowHosts', hosts: ['github.com'], honoured: true };
      },
    });
    const personality = { id: 'engineer', name: 'Engineer' } as never;
    await run(backend, 'echo hi', { personality });
    const create = s.fake.calls.find((c) => c.method === 'create');
    expect((create?.args[0] as { egress: { mode: string } } | undefined)?.egress.mode).toBe(
      'allowHosts',
    );
    expect(seen).toEqual(['engineer']);
  });
});

describe('runExecutionConformance over SandboxExecutionBackend', () => {
  it('passes through a test wrapper that injects a conformance-only workspace key', async () => {
    const { backend } = backendFor();
    // Decided (plan 08 Task 0.7): the wrapper lives in the test; the backend has no config knob.
    const wrapped: ExecutionBackend = {
      name: backend.name,
      isAvailable: () => backend.isAvailable(),
      exec: (cmd, opts) => backend.exec(cmd, { ...opts, workspaceKey: 'session:conformance' }),
      spawnSession: (id) => backend.spawnSession(id),
      mountsFor: (p) => backend.mountsFor(p),
      dispose: () => backend.dispose(),
      attest: () => backend.attest(),
    };
    const result = await runExecutionConformance(wrapped);
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
  });
});

describe('SandboxExecutionBackend proxied bindings (plan 08 Task 4.2)', () => {
  const NPM = 'npm_bound_secret_value';
  const secrets = resolver({
    'execution/sandbox/github_token': TOKEN,
    'execution/sandbox/npm_token': NPM,
  });
  const env = {
    GITHUB_TOKEN: 'execution/sandbox/github_token',
    NPM_TOKEN: 'execution/sandbox/npm_token',
  };

  it('a proxied name is absent from exec env, even when the caller passes it', async () => {
    const s = setup({ mode: 'memory' });
    const backend = new SandboxExecutionBackend({
      manager: s.manager,
      env,
      proxied: new Set(['GITHUB_TOKEN']),
      secrets,
    });
    const out = await run(backend, 'printenv GITHUB_TOKEN', { env: { GITHUB_TOKEN: 'x' } });
    expect(out.stdout).toBe('');
    const exec = s.fake.calls.find((c) => c.method === 'exec');
    expect((exec?.args[2] as { env: Record<string, string> } | undefined)?.env).toEqual({
      NPM_TOKEN: NPM,
    });
  });

  it('a proxied value stays in the scrub set (an upstream may echo it)', async () => {
    const s = setup({ mode: 'memory' });
    const backend = new SandboxExecutionBackend({
      manager: s.manager,
      env: { GITHUB_TOKEN: env.GITHUB_TOKEN },
      proxied: new Set(['GITHUB_TOKEN']),
      secrets,
    });
    const out = await run(backend, `echo ${TOKEN}`);
    expect(out.stdout).toBe('‹secret:GITHUB_TOKEN›\n');
    const feed = JSON.stringify(s.manager.activity.tail('goal:g1', 500));
    expect(feed).not.toContain(TOKEN);
  });

  it('only proxied bindings: the exec is not secret-bearing (secret_epoch stays 0)', async () => {
    const s = setup({ mode: 'memory' });
    const backend = new SandboxExecutionBackend({
      manager: s.manager,
      env: { GITHUB_TOKEN: env.GITHUB_TOKEN },
      proxied: new Set(['GITHUB_TOKEN']),
      secrets,
    });
    await run(backend, 'echo hi');
    expect(s.ledger.getByKey('goal:g1')?.secretEpoch).toBe(0);
    const plain = backendFor('memory', { GITHUB_TOKEN: env.GITHUB_TOKEN });
    await run(plain.backend, 'echo hi');
    expect(plain.ledger.getByKey('goal:g1')?.secretEpoch).toBe(1);
  });
});
