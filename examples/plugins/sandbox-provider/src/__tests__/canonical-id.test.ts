// Plan 08 FIX A end to end: a plugin installed under a non-canonical raw id (`Acme.IO_co`, the
// install directory's name) registers its provider under the CANONICAL id through the real plugin
// loader, `acme-io-co/local`; it is listed in the Settings catalog, refused until
// `execution.sandbox.trustedPlugins` names that canonical id, then resolves and runs a command.

import { join } from 'node:path';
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
import type { SecretsResolver } from '@ethosagent/types';
import { composeSandbox, resolveExecutionPosture, sandboxCatalog } from '@ethosagent/wiring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type LocalSandboxServer, startLocalSandboxServer } from '../local-server';

const PLUGIN_DIR = join(import.meta.dirname, '..', '..');
const RAW_ID = 'Acme.IO_co';
const NAME = 'acme-io-co/local';
const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;
const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };
const secrets: SecretsResolver = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

let server: LocalSandboxServer | undefined;
const registry = new DefaultSandboxProviderRegistry();

beforeAll(async () => {
  server = await startLocalSandboxServer();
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
  await loader.loadFromPluginDir(PLUGIN_DIR, RAW_ID);
});
afterAll(async () => {
  await server?.close();
});

function runtime(trustedPlugins?: string[]) {
  return composeSandbox({
    sandbox: {
      remote: 'sandbox',
      for: { engineer: NAME },
      providers: { [NAME]: { endpoint: server?.url ?? '' } },
      ...(trustedPlugins ? { trustedPlugins } : {}),
    },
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

describe(`a plugin loaded under raw id '${RAW_ID}'`, () => {
  it('registers under the canonical id and is listed in the catalog', async () => {
    expect(registry.list()).toEqual([NAME]);
    const catalog = await sandboxCatalog({
      devProviders: [],
      storage: new InMemoryStorage(),
      dataDir: '/s',
      secrets,
      logger: noopLogger,
      plugins: () => registry,
    })();
    expect(catalog.find((e) => e.name === NAME)).toMatchObject({
      source: 'plugin',
      trusted: false,
    });
  });

  it('is refused until trustedPlugins names the canonical id, then resolves', async () => {
    for (const trusted of [undefined, [], ['Acme.IO_co'], ['acme']]) {
      const refused = await postureOf(runtime(trusted));
      expect(refused.sandboxRefused?.reason).toBe('untrusted-plugin');
    }
    const rt = runtime(['acme-io-co']);
    expect((await postureOf(rt)).sandboxRefused).toBeUndefined();
    const m = await rt.managerFor(NAME);
    const { chunks } = await m.exec('session:canon', 'echo canonical', {});
    expect(await collectExec(chunks)).toMatchObject({ stdout: 'canonical\n', code: 0 });
    await m.destroy('session:canon', 'test');
    await rt.dispose();
  });
});
