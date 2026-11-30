// Plan 08 Wave 3, the Settings catalog for a plugin provider: copied from the loop's registry
// with its declared settings and pricing, `trusted` from config.yaml, unclaimed keys and refused
// values named, the stored probe read read-only with `effective` beside `declared`; an untrusted
// plugin is never asked `isAvailable()`.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultSandboxProviderRegistry, declaredKey } from '@ethosagent/execution-sandbox';
import { createFakeSandboxProvider } from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { SQLiteSandboxLedger } from '@ethosagent/sandbox-ledger';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sandboxCatalog } from '../sandbox-catalog';

const logger = noopLogger;
const NO_SECRETS = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
const settings = [
  { key: 'endpoint', label: 'Endpoint', kind: 'string' as const },
  { key: 'size', label: 'Size', kind: 'number' as const, min: 1, max: 8 },
];
const pricing = {
  vcpuSecondUsd: 0.00001,
  gibSecondUsd: 0.000002,
  source: 'example',
  asOf: '2026-11-29',
};

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(configLines: string[]) {
  dir = mkdtempSync(join(tmpdir(), 'sandbox-catalog-'));
  writeFileSync(
    join(dir, 'config.yaml'),
    ['provider: ollama', 'model: m', ...configLines].join('\n'),
  );
  const plugins = new DefaultSandboxProviderRegistry();
  const isAvailable = vi.fn(async () => true);
  plugins.register(
    'acme/cloud',
    () => {
      const p = createFakeSandboxProvider({ mode: 'memory', name: 'acme/cloud', egress: 'cidr' });
      return Object.assign(p, { isAvailable });
    },
    { settings, pricing, version: '2.0.0' },
  );
  const catalog = sandboxCatalog({
    devProviders: [],
    storage: new FsStorage(),
    dataDir: dir,
    secrets: NO_SECRETS,
    logger,
    plugins: () => plugins,
  });
  return { catalog, isAvailable };
}

describe('sandboxCatalog, plugin providers', () => {
  it('lists an untrusted plugin without asking it anything', async () => {
    const { catalog, isAvailable } = setup([]);
    const entry = (await catalog()).find((e) => e.name === 'acme/cloud');
    expect(entry).toMatchObject({
      source: 'plugin',
      trusted: false,
      available: false,
      probed: true,
      version: '2.0.0',
      settings,
      pricing,
    });
    expect(entry?.probe).toBeUndefined();
    expect(isAvailable).not.toHaveBeenCalled();
  });

  it('a trusted plugin: availability, unclaimed keys, refused values and the stored probe', async () => {
    const { catalog } = setup([
      'execution.sandbox.trustedPlugins: acme',
      'execution.sandbox.providers.acme/cloud.endpoint: http://127.0.0.1:1',
      'execution.sandbox.providers.acme/cloud.size: 99',
      'execution.sandbox.providers.acme/cloud.mystery: x',
    ]);
    const ledger = new SQLiteSandboxLedger(join(dir, 'sandboxes.db'));
    ledger.recordProviderProbe({
      provider: 'acme/cloud',
      version: '2.0.0',
      ranAt: 1,
      status: 'downgraded',
      declaredKey: declaredKey(
        createFakeSandboxProvider({ mode: 'memory', name: 'acme/cloud', egress: 'cidr' })
          .capabilities,
      ),
      findings: [
        { capability: 'hibernate', declared: 'memory', effective: 'filesystem', reason: 'r' },
      ],
    });
    ledger.close();
    const entry = (await catalog()).find((e) => e.name === 'acme/cloud');
    expect(entry).toMatchObject({ trusted: true, available: true });
    expect(entry?.declared.hibernate).toBe('memory');
    expect(entry?.capabilities.hibernate).toBe('filesystem');
    expect(entry?.probe?.status).toBe('downgraded');
    expect(entry?.unclaimedKeys).toEqual(['execution.sandbox.providers.acme/cloud.mystery']);
    expect(entry?.settingErrors).toEqual([
      "execution.sandbox.providers.acme/cloud.size: invalid value '99' (must be at most 8); ignored.",
    ]);
  });
});
