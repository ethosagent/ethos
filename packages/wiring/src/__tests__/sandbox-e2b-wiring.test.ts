// Plan 08 Task 1.1 — E2B in the built-in provider registry: always registered,
// available only when its key is in the vault (a presence check, never a call
// to E2B), configured from `execution.sandbox.providers.e2b.*` minus the key.
import { join } from 'node:path';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { createMemoryLedger } from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { SandboxProviderFactory, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import {
  composeSandbox,
  registerBuiltinSandboxProviders,
  sandboxCatalog,
} from '../compose-sandbox';
import { resolveExecutionPosture } from '../resolve-execution-posture';

const KEY_REF = 'execution/e2b/api_key';
const REF = ['${', `secrets:${KEY_REF}`, '}'].join('');
const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;
const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };

function vault(key: string | null): SecretsResolver & { gets: string[] } {
  const gets: string[] = [];
  return {
    gets,
    get: async (ref) => {
      gets.push(ref);
      return ref === KEY_REF ? key : null;
    },
    set: async () => {},
    delete: async () => {},
    list: async () => [],
  };
}

function e2bRuntime(key: string | null, providers?: Record<string, Record<string, string>>) {
  const registry = new DefaultSandboxProviderRegistry();
  const storage = new InMemoryStorage();
  registerBuiltinSandboxProviders(registry, { devProviders: [], storage, dataDir: '/s' });
  const rt = composeSandbox({
    sandbox: { for: { engineer: 'e2b' }, ...(providers ? { providers } : {}) },
    registry,
    dataDir: '/s',
    storage,
    secrets: vault(key),
    logger: noopLogger,
    ledger: createMemoryLedger(),
    startReapers: false,
  });
  return { rt, registry };
}

const postureOf = async (rt: ReturnType<typeof e2bRuntime>['rt']) => {
  await rt.primeConfigured();
  return resolveExecutionPosture({
    personality: ENGINEER,
    containerized: NOT_CONTAINERIZED,
    sshConfigured: false,
    sandbox: rt.postureInput(),
  });
};

describe('e2b is a built-in sandbox provider', () => {
  it('is registered without any dev flag', () => {
    const { registry } = e2bRuntime(null);
    expect(registry.list()).toContain('e2b');
  });

  it('with no key in the vault the posture is credentials-missing, decided without dialling', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const posture = await postureOf(e2bRuntime(null).rt);
    expect(posture.sandboxRefused?.reason).toBe('credentials-missing');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('with the key in the vault the posture routes to e2b', async () => {
    const posture = await postureOf(e2bRuntime('e2b_key_value_123456').rt);
    expect(posture.backend).toBe('sandbox');
    expect(posture.sandboxProvider).toBe('e2b');
    expect(posture.sandboxRefused).toBeUndefined();
  });

  it('declares region unpinnable without a domain and operator-chosen with one', async () => {
    const plain = e2bRuntime('k').rt;
    await plain.primeConfigured();
    expect(plain.capabilitiesOf('e2b')?.regions).toBe('unpinnable');
    const vouched = e2bRuntime('k', { e2b: { domain: 'e2b.eu.example' } }).rt;
    await vouched.primeConfigured();
    expect(vouched.capabilitiesOf('e2b')?.regions).toBe('operator');
  });

  it('hands the factory its provider block minus the credential', async () => {
    const seen: Array<Record<string, string>> = [];
    const registry = new DefaultSandboxProviderRegistry();
    const spy: SandboxProviderFactory = (ctx) => {
      seen.push({ ...ctx.config });
      throw new Error('spy');
    };
    registry.register('e2b', spy);
    const rt = composeSandbox({
      sandbox: {
        for: { engineer: 'e2b' },
        providers: { e2b: { apiKey: REF, domain: 'x.example' } },
      },
      registry,
      dataDir: '/s',
      storage: new InMemoryStorage(),
      secrets: vault('k'),
      logger: noopLogger,
      ledger: createMemoryLedger(),
      startReapers: false,
    });
    await rt.primeConfigured();
    expect(seen).toEqual([{ domain: 'x.example' }]);
  });
});

describe('the Settings catalog lists e2b', () => {
  const catalog = async (key: string | null, configLines: string[] = []) => {
    const storage = new InMemoryStorage();
    await storage.mkdir('/s');
    await storage.write(join('/s', 'config.yaml'), ['provider: ollama', ...configLines].join('\n'));
    const secrets = vault(key);
    const list = await sandboxCatalog({
      devProviders: [],
      storage,
      dataDir: '/s',
      secrets,
      logger: noopLogger,
    })();
    return { entry: list.find((e) => e.name === 'e2b'), secrets };
  };

  it('as a builtin, unavailable until the key is stored', async () => {
    expect((await catalog(null)).entry).toMatchObject({ source: 'builtin', available: false });
    const { entry, secrets } = await catalog('e2b_key_value_123456');
    expect(entry).toMatchObject({ source: 'builtin', available: true });
    // E2B's probe reads only its own key (the other built-ins read theirs).
    expect(secrets.gets.filter((r) => r.startsWith('execution/e2b/'))).toEqual([KEY_REF]);
  });

  it('with the saved domain applied, so the region control follows config.yaml', async () => {
    expect((await catalog('k')).entry?.capabilities.regions).toBe('unpinnable');
    const { entry } = await catalog('k', [
      'execution.sandbox.providers.e2b.domain: e2b.eu.example',
    ]);
    expect(entry?.capabilities.regions).toBe('operator');
  });
});
