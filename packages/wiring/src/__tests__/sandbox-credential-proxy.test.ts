// Plan 08 Wave 4 (Task 4.2): composition of the credential proxy. A proxied binding on a provider
// that can proxy reaches the upstream as a header, never the exec env; on one that cannot, the
// posture is `credential-proxy-unsupported`, the backend refuses, and no box is ever created.

import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxProvider,
  type FakeUpstreamRequest,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { composeSandbox } from '../compose-sandbox';
import { resolveExecutionPosture } from '../resolve-execution-posture';
import { credentialProxyLine, proxyHealthNotes } from '../sandbox-admin';

const TOKEN = 'ghp_composed_proxy_secret';
const ref = (path: string) => ['${', 'secrets:', path, '}'].join('');
const ENGINEER = {
  id: 'engineer',
  name: 'engineer',
  toolset: ['terminal'],
  safety: { network: { allow: ['api.github.com', 'example.org'] } },
} as never;
const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };

function vault(values: Record<string, string>): SecretsResolver {
  return {
    get: async (k) => values[k] ?? null,
    set: async () => undefined,
    delete: async () => undefined,
    list: async () => Object.keys(values),
  };
}

function rig(opts: { credentialProxy: boolean; hosts?: string[]; vaulted?: boolean }) {
  const seen: FakeUpstreamRequest[] = [];
  let fake: FakeSandboxProvider | undefined;
  const registry = new DefaultSandboxProviderRegistry();
  registry.register('fake', () => {
    fake = createFakeSandboxProvider({
      mode: 'filesystem',
      egress: 'domain',
      ...(opts.credentialProxy ? { credentialProxy: true } : {}),
      upstream: (r) => seen.push(r),
    });
    return fake;
  });
  const rt = composeSandbox({
    sandbox: {
      remote: 'sandbox',
      provider: 'fake',
      for: { engineer: 'fake' },
      env: { GITHUB_TOKEN: ref('execution/sandbox/env/GITHUB_TOKEN') },
      proxy: { GITHUB_TOKEN: { enabled: true, hosts: opts.hosts ?? ['api.github.com'] } },
    },
    registry,
    dataDir: '/s',
    storage: new InMemoryStorage(),
    secrets: vault(opts.vaulted === false ? {} : { 'execution/sandbox/env/GITHUB_TOKEN': TOKEN }),
    logger: noopLogger,
    ledger: createMemoryLedger(),
    startReapers: false,
  });
  const posture = async () => {
    await rt.primeConfigured();
    return resolveExecutionPosture({
      personality: ENGINEER,
      containerized: NOT_CONTAINERIZED,
      sshConfigured: false,
      sandbox: rt.postureInput(),
    });
  };
  const exec = async (cmd: string) => {
    const backend = await rt.backendFor('fake');
    return collectExec(backend.exec(cmd, { workspaceKey: 'goal:g1', personality: ENGINEER }));
  };
  return { rt, posture, exec, seen, fake: () => fake };
}

describe('credential proxy composition', () => {
  it('a proxying provider: no secret in env, the header on api.github.com only', async () => {
    const r = rig({ credentialProxy: true });
    const ok = await r.posture();
    expect(ok.backend).toBe('sandbox');
    expect(ok.sandboxRefused).toBeUndefined();
    expect((await r.exec('printenv GITHUB_TOKEN')).stdout).toBe('');
    await r.exec('curl -sS https://api.github.com/user');
    await r.exec('curl -sS https://example.org/');
    expect(r.seen.map((x) => [x.host, x.headers.authorization])).toEqual([
      ['api.github.com', `Bearer ${TOKEN}`],
      ['example.org', undefined],
    ]);
    // The upstream echoes the header back; the backend scrubs it from the tool output.
    const echoed = await r.exec('curl -sS https://api.github.com/user');
    expect(echoed.stdout).not.toContain(TOKEN);
    expect(echoed.stdout).toContain('‹secret:GITHUB_TOKEN›');
    expect(JSON.stringify(r.rt.activity.tail('goal:g1', 500))).not.toContain(TOKEN);
    expect(credentialProxyLine(r.rt, 'fake')).toBe(
      'GITHUB_TOKEN → api.github.com (outside the box)',
    );
    await r.rt.dispose();
  });

  it('a provider that cannot proxy: refused posture and backend, zero boxes created', async () => {
    const r = rig({ credentialProxy: false });
    const p = await r.posture();
    expect(p.sandboxRefused?.reason).toBe('credential-proxy-unsupported');
    expect(p.sandboxRefused?.message).toContain('execution.sandbox.proxy.GITHUB_TOKEN');
    await expect(r.exec('echo hi')).rejects.toThrow(/credential-proxy-unsupported/);
    const manager = await r.rt.managerFor('fake');
    await expect(manager.ensureRunning('goal:g2')).rejects.toThrow(/cannot proxy credentials/);
    expect(r.fake()?.calls.filter((c) => c.method === 'create')).toEqual([]);
    expect(credentialProxyLine(r.rt, 'fake')).toBe(
      'refused: provider cannot proxy (GITHUB_TOKEN → api.github.com)',
    );
    await r.rt.dispose();
  });

  it('a host outside the personality egress is refused at create, naming the host', async () => {
    const r = rig({ credentialProxy: true, hosts: ['evil.example'] });
    await expect(r.exec('echo hi')).rejects.toThrow(/host evil\.example is not allowed/);
    expect(r.fake()?.calls.filter((c) => c.method === 'create')).toEqual([]);
    await r.rt.dispose();
  });

  it('a missing vault entry refuses the bind with SandboxSecretMissingError', async () => {
    const r = rig({ credentialProxy: true, vaulted: false });
    await expect(r.exec('echo hi')).rejects.toThrow(/GITHUB_TOKEN/);
    expect(r.fake()?.calls.filter((c) => c.method === 'create')).toEqual([]);
    await r.rt.dispose();
  });

  it('an invalid proxy entry refuses the backend instead of falling back to env', async () => {
    const registry = new DefaultSandboxProviderRegistry();
    registry.register('fake', () => createFakeSandboxProvider({ mode: 'filesystem' }));
    const rt = composeSandbox({
      sandbox: {
        remote: 'sandbox',
        provider: 'fake',
        env: { GITHUB_TOKEN: ref('execution/sandbox/env/GITHUB_TOKEN') },
        proxy: {
          GITHUB_TOKEN: {
            enabled: true,
            invalid: 'execution.sandbox.proxy.GITHUB_TOKEN.hosts bad',
          },
        },
      },
      registry,
      dataDir: '/s',
      storage: new InMemoryStorage(),
      secrets: vault({ 'execution/sandbox/env/GITHUB_TOKEN': TOKEN }),
      logger: noopLogger,
      ledger: createMemoryLedger(),
      startReapers: false,
    });
    await expect(rt.backendFor('fake')).rejects.toThrow(/proxy\.GITHUB_TOKEN\.hosts bad/);
    await rt.dispose();
  });
});

describe('proxyHealthNotes (doctor and sandboxes.health)', () => {
  const proxy = {
    GITHUB_TOKEN: {
      enabled: true,
      hosts: ['api.github.com'],
      header: 'Authorization',
      prefix: 'Bearer ',
    },
    NPM_TOKEN: { enabled: false, hosts: [], header: 'Authorization', prefix: 'Bearer ' },
    BAD: { enabled: true, hosts: [], header: 'Authorization', prefix: '', error: 'hosts bad' },
  };
  it('names bindings and hosts only, and says when the provider cannot proxy', () => {
    expect(proxyHealthNotes({ proxy }, true)).toEqual([
      'credential proxy: GITHUB_TOKEN → api.github.com (outside the box)',
      'credential proxy BAD refused until fixed: hosts bad (exec refused)',
    ]);
    expect(proxyHealthNotes({ proxy }, false)[0]).toBe(
      'credential proxy: GITHUB_TOKEN refused: provider cannot proxy (exec refused, never put in env)',
    );
  });
});
