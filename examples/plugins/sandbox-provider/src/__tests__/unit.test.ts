// The example plugin end to end inside Ethos, with no external service: the REAL plugin loader
// registers `sandbox-example/local` with its declared settings, pricing and package version; the
// runtime refuses it until the plugin is trusted; trusted, it runs a command in a box on the
// local fake server; an over-claiming setting is downgraded by the startup probe; the declared
// fields and the plugin-declared rate reach the Settings catalog and the doctor report.

import { join } from 'node:path';
import { resolveSandbox } from '@ethosagent/config';
import {
  DefaultHookRegistry,
  DefaultLLMProviderRegistry,
  DefaultMemoryProviderRegistry,
  DefaultPersonalityRegistry,
  DefaultToolRegistry,
} from '@ethosagent/core';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { collectExec, createMemoryLedger } from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { PluginLoader } from '@ethosagent/plugin-loader';
import type { PluginRegistries } from '@ethosagent/plugin-sdk';
import { FsStorage, InMemoryStorage } from '@ethosagent/storage-fs';
import type { SandboxProviderRegistry, SecretsResolver } from '@ethosagent/types';
import {
  composeSandbox,
  resolveExecutionPosture,
  sandboxCatalog,
  sandboxHealth,
} from '@ethosagent/wiring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_PRICING, LOCAL_SETTINGS, TOKEN_REF } from '../index';
import { type LocalSandboxServer, startLocalSandboxServer } from '../local-server';

const PLUGIN_DIR = join(import.meta.dirname, '..', '..');
const NAME = 'sandbox-example/local';
const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;
const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };

let server: LocalSandboxServer | undefined;
let registry: SandboxProviderRegistry;
const vault = new Map<string, string>([[TOKEN_REF, 'drill-token']]);
const secrets: SecretsResolver = {
  get: async (ref) => vault.get(ref) ?? null,
  set: async (ref, v) => void vault.set(ref, v),
  delete: async (ref) => void vault.delete(ref),
  list: async () => [...vault.keys()],
};

beforeAll(async () => {
  server = await startLocalSandboxServer({ token: 'drill-token' });
  registry = new DefaultSandboxProviderRegistry();
  const registries: PluginRegistries = {
    tools: new DefaultToolRegistry(),
    hooks: new DefaultHookRegistry(),
    injectors: [],
    injectorPluginIds: new Map(),
    personalities: new DefaultPersonalityRegistry(),
    llmProviders: new DefaultLLMProviderRegistry(),
    memoryProviders: new DefaultMemoryProviderRegistry(),
    sandboxProviders: registry,
  };
  const loader = new PluginLoader(registries, { storage: new FsStorage(), logger: noopLogger });
  // The plugin id is the install directory's name; `~/.ethos/plugins/sandbox-example/` gives it.
  await loader.loadFromPluginDir(PLUGIN_DIR, 'sandbox-example');
});
afterAll(async () => {
  await server?.close();
});

function runtime(sandbox: Parameters<typeof composeSandbox>[0]['sandbox']) {
  return composeSandbox({
    sandbox: { remote: 'sandbox', for: { engineer: NAME }, ...sandbox },
    registry,
    dataDir: '/s',
    storage: new InMemoryStorage(),
    secrets,
    logger: noopLogger,
    ledger: createMemoryLedger(),
    startReapers: false,
    probe: 'run',
  });
}

async function postureOf(rt: ReturnType<typeof runtime>) {
  await rt.primeConfigured();
  return resolveExecutionPosture({
    personality: ENGINEER,
    containerized: NOT_CONTAINERIZED,
    sshConfigured: false,
    sandbox: rt.postureInput(),
  });
}

const endpoint = () => ({ [NAME]: { endpoint: server?.url ?? '' } });

describe('sandbox-example/local through the real plugin loader', () => {
  it('registers under <pluginId>/<name> with its settings, pricing and package version', () => {
    expect(registry.list()).toContain(NAME);
    expect(registry.describe?.(NAME)).toEqual({
      settings: LOCAL_SETTINGS,
      pricing: LOCAL_PRICING,
      version: '1.0.0',
    });
  });

  it('is refused until trusted, and runs a command in a box once it is', async () => {
    const untrusted = runtime({ providers: endpoint() });
    expect((await postureOf(untrusted)).sandboxRefused?.reason).toBe('untrusted-plugin');
    expect(server?.boxes.size).toBe(0);

    const rt = runtime({ providers: endpoint(), trustedPlugins: ['sandbox-example'] });
    expect((await postureOf(rt)).sandboxRefused).toBeUndefined();
    // The probe box is gone; the probe passed on this honest provider.
    expect(rt.probeOf(NAME)?.probe?.status).toBe('passed');
    expect(server?.boxes.size).toBe(0);
    const m = await rt.managerFor(NAME);
    const { chunks } = await m.exec('session:drill', 'echo "hello $WHO"', { env: { WHO: 'box' } });
    const out = await collectExec(chunks);
    expect(out).toMatchObject({ stdout: 'hello box\n', code: 0 });
    expect(server?.boxes.size).toBe(1);
    await m.destroy('session:drill', 'test');
    expect(server?.boxes.size).toBe(0);
  });

  it('an over-claiming setting (claimMemory) is downgraded by the startup probe', async () => {
    const rt = runtime({
      providers: { [NAME]: { endpoint: server?.url ?? '', claimMemory: 'true' } },
      trustedPlugins: ['sandbox-example'],
    });
    await postureOf(rt);
    expect(rt.probeOf(NAME)?.probe?.findings).toEqual([
      expect.objectContaining({
        capability: 'hibernate',
        declared: 'memory',
        effective: 'filesystem',
      }),
    ]);
    expect(rt.capabilitiesOf(NAME)?.hibernate).toBe('filesystem');
  });

  it('its declared fields and plugin-declared rate reach the Settings catalog and doctor', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir('/s');
    await storage.write(
      '/s/config.yaml',
      [
        'provider: ollama',
        'model: m',
        'execution.sandbox.trustedPlugins: sandbox-example',
        `execution.sandbox.for.engineer: ${NAME}`,
        `execution.sandbox.providers.${NAME}.endpoint: ${server?.url}`,
        `execution.sandbox.providers.${NAME}.colour: blue`,
      ].join('\n'),
    );
    const catalog = await sandboxCatalog({
      devProviders: [],
      storage,
      dataDir: '/s',
      secrets,
      logger: noopLogger,
      plugins: () => registry,
    })();
    const entry = catalog.find((e) => e.name === NAME);
    expect(entry).toMatchObject({
      source: 'plugin',
      trusted: true,
      available: true,
      settings: LOCAL_SETTINGS,
      pricing: LOCAL_PRICING,
      unclaimedKeys: [`execution.sandbox.providers.${NAME}.colour`],
    });
    const report = await sandboxHealth({
      cfg: resolveSandbox({ for: { engineer: NAME }, trustedPlugins: ['sandbox-example'] }),
      devProviders: [],
      catalog,
      rt: undefined,
    });
    const health = report.providers.find((p) => p.name === NAME);
    expect(health?.pricing).toEqual({ basis: 'plugin-declared', rate: LOCAL_PRICING });
    expect(health?.probe).toBe('pending');
    expect(health?.notes).toContain(
      `unclaimed key execution.sandbox.providers.${NAME}.colour: not a setting this provider declares; ignored`,
    );
  });
});
