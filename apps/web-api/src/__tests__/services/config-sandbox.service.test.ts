import { join } from 'node:path';
import { loadConfigStrict, SANDBOX_PROVIDER_FIELDS } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import type { SandboxCapabilities } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService, type ConfigUpdateInput } from '../../services/config.service';
import { ExecutionService } from '../../services/execution.service';
import type { SandboxCatalogEntry } from '../../services/sandbox-providers.service';

// Plan 08-sandbox-providers Task 0.10: `execution.remote` / `execution.sandbox.*` through
// config.get and config.update, and the `execution.sandboxProviders` listing.

const DATA = '/data';
const ENV_REF = (name: string) => ['${', 'secrets:execution/sandbox/env/', name, '}'].join('');

let storage: InMemoryStorage;
let secrets: InMemorySecretsResolver;
let service: ConfigService;

beforeEach(async () => {
  storage = new InMemoryStorage();
  secrets = new InMemorySecretsResolver();
  await storage.mkdir(DATA);
  service = new ConfigService({
    config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
    secrets,
  });
});

const writeBase = async (extra: string[] = []) => {
  await storage.write(
    join(DATA, 'config.yaml'),
    [
      'provider: anthropic',
      'model: m',
      'apiKey: sk-keep-this1',
      'personality: researcher',
      ...extra,
    ].join('\n'),
  );
};
const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';

const loadFromDataDir = async () => {
  const prev = process.env.ETHOS_STATE_DIR;
  process.env.ETHOS_STATE_DIR = DATA;
  try {
    return await loadConfigStrict(storage, secrets);
  } finally {
    if (prev === undefined) delete process.env.ETHOS_STATE_DIR;
    else process.env.ETHOS_STATE_DIR = prev;
  }
};

describe('ConfigService — execution.sandbox.*', () => {
  it('get reports the documented defaults on a config with no sandbox key', async () => {
    await writeBase();
    expect((await service.get()).executionSandbox).toEqual({
      remote: 'ssh',
      provider: null,
      for: {},
      idleMinutes: 5,
      backstopExtraMinutes: 5,
      retainHours: 24,
      snapshotTtlHours: null,
      maxCostUsd: null,
      egressAllow: [],
      region: null,
      template: null,
      cpu: 2,
      memoryMb: 4096,
      envPreviews: {},
      proxy: {},
      // One block per provider in the table: plain fields null, secret fields as null previews.
      providers: Object.fromEntries(
        Object.entries(SANDBOX_PROVIDER_FIELDS).map(([name, fields]) => [
          name,
          Object.fromEntries(
            Object.entries(fields)
              .filter(([, f]) => !f.secret)
              .map(([f]) => [f, null]),
          ),
        ]),
      ),
      providerPreviews: Object.fromEntries(
        Object.entries(SANDBOX_PROVIDER_FIELDS).map(([name, fields]) => [
          name,
          Object.fromEntries(
            Object.entries(fields)
              .filter(([, f]) => f.secret)
              .map(([f]) => [f, null]),
          ),
        ]),
      ),
      workloads: ['goals', 'evals', 'jobs', 'chat'],
      providerSettings: {},
      trustedPlugins: [],
      probe: false,
      activity: { bufferLines: 500 },
      seed: { url: null, ref: 'main', depth: 1, tokenSecretPreview: null, reuseSnapshot: true },
    });
  });

  it('writes every key under its dotted name and the loader accepts the file', async () => {
    await writeBase();
    await service.update({
      executionSandbox: {
        remote: 'sandbox',
        provider: 'e2b',
        for: { researcher: 'acme/cloud' },
        idleMinutes: 10,
        backstopExtraMinutes: 7,
        retainHours: 48,
        snapshotTtlHours: 100,
        maxCostUsd: 2.5,
        egressAllow: ['github.com', '*.npmjs.org'],
        region: 'us-east-1',
        template: 'base',
        cpu: 4,
        memoryMb: 8192,
        env: { GITHUB_TOKEN: 'ghp_realtokenvalue1234' },
      },
    });
    const written = await file();
    for (const line of [
      'execution.remote: sandbox',
      'execution.sandbox.provider: e2b',
      'execution.sandbox.for.researcher: acme/cloud',
      'execution.sandbox.idleMinutes: 10',
      'execution.sandbox.backstopExtraMinutes: 7',
      'execution.sandbox.retainHours: 48',
      'execution.sandbox.snapshotTtlHours: 100',
      'execution.sandbox.maxCostUsd: 2.5',
      'execution.sandbox.egress.allow: "github.com,*.npmjs.org"',
      'execution.sandbox.region: us-east-1',
      'execution.sandbox.template: base',
      'execution.sandbox.cpu: 4',
      'execution.sandbox.memoryMb: 8192',
    ]) {
      expect(written).toContain(line);
    }
    const loaded = await loadFromDataDir();
    expect(loaded?.parseErrors).toEqual([]);
    expect(loaded?.deprecations.filter((w) => w.includes('sandbox'))).toEqual([]);
    expect(loaded?.config.executionSandbox).toMatchObject({
      remote: 'sandbox',
      provider: 'e2b',
      for: { researcher: 'acme/cloud' },
      egress: { allow: ['github.com', '*.npmjs.org'] },
      cpu: 4,
    });
  });

  it('vaults an env value, returns only a preview, and never the raw value', async () => {
    await writeBase();
    await service.update({ executionSandbox: { env: { GITHUB_TOKEN: 'ghp_realtokenvalue1234' } } });
    expect(await file()).toContain(
      `execution.sandbox.env.GITHUB_TOKEN: "${ENV_REF('GITHUB_TOKEN')}"`,
    );
    expect(await file()).not.toContain('ghp_realtokenvalue1234');
    expect(await secrets.get('execution/sandbox/env/GITHUB_TOKEN')).toBe('ghp_realtokenvalue1234');
    const read = await service.get();
    expect(read.executionSandbox.envPreviews).toEqual({ GITHUB_TOKEN: 'ghp…1234' });
    expect(JSON.stringify(read)).not.toContain('ghp_realtokenvalue1234');
  });

  it('keeps the stored env reference when the value is blank', async () => {
    await writeBase();
    await service.update({ executionSandbox: { env: { GITHUB_TOKEN: 'ghp_realtokenvalue1234' } } });
    await service.update({ executionSandbox: { env: { GITHUB_TOKEN: '' }, cpu: 3 } });
    expect(await file()).toContain(ENV_REF('GITHUB_TOKEN'));
    expect(await secrets.get('execution/sandbox/env/GITHUB_TOKEN')).toBe('ghp_realtokenvalue1234');
    expect((await service.get()).executionSandbox.cpu).toBe(3);
  });

  it('null removes the variable, its line and its vault entry', async () => {
    await writeBase();
    await service.update({
      executionSandbox: {
        env: { GITHUB_TOKEN: 'ghp_realtokenvalue1234', KEEP: 'keep-value-12345' },
      },
    });
    await service.update({ executionSandbox: { env: { GITHUB_TOKEN: null } } });
    expect(await file()).not.toContain('GITHUB_TOKEN');
    expect(await secrets.get('execution/sandbox/env/GITHUB_TOKEN')).toBeNull();
    expect(await secrets.get('execution/sandbox/env/KEEP')).toBe('keep-value-12345');
    expect(Object.keys((await service.get()).executionSandbox.envPreviews)).toEqual(['KEEP']);
  });

  it('refuses an env value that points at another vault entry', async () => {
    await writeBase();
    await secrets.set('providers/anthropic/apiKey', 'sk-real');
    await expect(
      service.update({
        executionSandbox: {
          env: { STOLEN: ['${', 'secrets:providers/anthropic/apiKey', '}'].join('') },
        },
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(await file()).not.toContain('STOLEN');
  });

  it.each([
    'PATH',
    'HOME',
    'SHELL',
    'LD_PRELOAD',
    'LD_AUDIT',
    'DYLD_INSERT_LIBRARIES',
    'NODE_OPTIONS',
    'BASH_ENV',
    'ENV',
    'PYTHONPATH',
    'PYTHONSTARTUP',
    'ETHOS_GIT_TOKEN',
  ])('refuses the reserved env name %s before writing anything, naming the key', async (name) => {
    await writeBase();
    await expect(
      service.update({ executionSandbox: { env: { [name]: 'value-long-enough' } } }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining(`execution.sandbox.env.${name}`),
    });
    expect(await file()).not.toContain('execution.sandbox');
    expect(await secrets.get(`execution/sandbox/env/${name}`)).toBeNull();
  });

  it('merges per field: an update of one key leaves the others', async () => {
    await writeBase(['execution.sandbox.provider: e2b', 'execution.sandbox.idleMinutes: 9']);
    await service.update({ executionSandbox: { retainHours: 12 } });
    const r = (await service.get()).executionSandbox;
    expect(r).toMatchObject({ provider: 'e2b', idleMinutes: 9, retainHours: 12 });
  });

  it('null clears a key so its default applies again', async () => {
    await writeBase([
      'execution.remote: sandbox',
      'execution.sandbox.idleMinutes: 9',
      'execution.sandbox.maxCostUsd: 3',
      'execution.sandbox.egress.allow: a.com',
    ]);
    await service.update({
      executionSandbox: { remote: null, idleMinutes: null, maxCostUsd: null, egressAllow: null },
    });
    const written = await file();
    expect(written).not.toContain('execution.remote');
    expect(written).not.toContain('execution.sandbox');
    expect((await service.get()).executionSandbox).toMatchObject({
      remote: 'ssh',
      idleMinutes: 5,
      maxCostUsd: null,
      egressAllow: [],
    });
  });

  it('sets and removes a per-personality provider without touching the others', async () => {
    await writeBase(['execution.sandbox.for.researcher: e2b', 'execution.sandbox.for.coder: fake']);
    await service.update({ executionSandbox: { for: { researcher: null, writer: 'acme/cloud' } } });
    expect((await service.get()).executionSandbox.for).toEqual({
      coder: 'fake',
      writer: 'acme/cloud',
    });
    const written = await file();
    expect(written).not.toContain('for.researcher');
  });

  it('replaces the egress allowlist wholesale', async () => {
    await writeBase(['execution.sandbox.egress.allow: a.com,b.com']);
    await service.update({ executionSandbox: { egressAllow: ['c.com'] } });
    expect((await service.get()).executionSandbox.egressAllow).toEqual(['c.com']);
  });

  it.each([
    ['idleMinutes', { idleMinutes: 1 }],
    ['backstopExtraMinutes', { backstopExtraMinutes: 61 }],
    ['retainHours', { retainHours: 8761 }],
    ['snapshotTtlHours', { snapshotTtlHours: 0 }],
    ['maxCostUsd', { maxCostUsd: 0 }],
    ['cpu', { cpu: 9 }],
    ['memoryMb', { memoryMb: 100 }],
    ['remote', { remote: 'banana' as never }],
    ['provider', { provider: 'Not A Provider' }],
    ['for', { for: { researcher: 'Not A Provider' } }],
    ['env name', { env: { lower: 'x' } }],
    ['egressAllow', { egressAllow: ['bad host'] }],
    ['region', { region: '-bad' }],
    ['template', { template: 'has space' }],
  ] satisfies Array<[string, NonNullable<ConfigUpdateInput['executionSandbox']>]>)(
    'refuses an invalid %s before writing anything',
    async (_label, executionSandbox) => {
      await writeBase();
      await expect(
        service.update({ executionSandbox: { idleMinutes: 7, ...executionSandbox } }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
      expect(await file()).not.toContain('execution.sandbox');
      expect(await file()).not.toContain('execution.remote');
    },
  );

  it('reports the loader effective value when the file holds an out-of-range number', async () => {
    await writeBase(['execution.sandbox.idleMinutes: 1', 'execution.sandbox.memoryMb: 999999']);
    expect((await service.get()).executionSandbox).toMatchObject({
      idleMinutes: 2,
      memoryMb: 65_536,
    });
  });
});

const CAPS: SandboxCapabilities = {
  provider: 'fake',
  hibernate: 'memory',
  resumeIdentity: 'same',
  snapshotTtlMs: null,
  snapshot: true,
  egress: 'domain',
  egressLive: false,
  stdin: true,
  ports: 'none',
  fork: false,
  gpu: false,
  regions: 'unpinnable',
  selfHosted: false,
  maxSessionMs: null,
  idleBackstop: 'none',
  credentialProxy: false,
};
const metrics = (provider: string) => ({
  provider,
  workspaces: 2,
  restores: 3,
  restoreP50Ms: 150,
  restoreP95Ms: 800,
  pauseRefusals: 1,
  downgrades: 1,
  seedSnapshots: 4,
});
const entry = (name: string, source: SandboxCatalogEntry['source']): SandboxCatalogEntry => ({
  name,
  available: true,
  capabilities: { ...CAPS, provider: name },
  declared: { ...CAPS, provider: name },
  source,
  trusted: true,
  probed: false,
  offered: true,
  liveVerified: source === 'dev',
  metrics: metrics(name),
});

function executionService(opts: {
  catalog?: () => Promise<readonly SandboxCatalogEntry[]>;
  dev?: readonly string[];
}) {
  return new ExecutionService({
    config: { read: async () => null },
    personalities: { list: () => [] },
    ...(opts.catalog ? { sandboxCatalog: opts.catalog } : {}),
    ...(opts.dev ? { devSandboxProviders: opts.dev } : {}),
  });
}

describe('execution.sandboxProviders', () => {
  it('is empty until a catalog is wired', async () => {
    expect(await executionService({}).sandboxProviders()).toEqual([]);
  });

  it('lists the catalog sorted by name, with capabilities as declared', async () => {
    const svc = executionService({
      catalog: async () => [entry('modal', 'builtin'), entry('e2b', 'builtin')],
    });
    const list = await svc.sandboxProviders();
    expect(list.map((e) => e.name)).toEqual(['e2b', 'modal']);
    expect(list[0]?.capabilities.regions).toBe('unpinnable');
  });

  it('carries the ledger metrics per provider (plan 08 Task 1.6), without the provider echo', async () => {
    const svc = executionService({ catalog: async () => [entry('e2b', 'builtin')] });
    const [e2b] = await svc.sandboxProviders();
    const { provider: _, ...wire } = metrics('e2b');
    expect(e2b?.metrics).toEqual(wire);
  });

  it('lists fake only when the dev flag names it', async () => {
    const catalog = async () => [entry('e2b', 'builtin'), entry('fake', 'dev')];
    expect((await executionService({ catalog }).sandboxProviders()).map((e) => e.name)).toEqual([
      'e2b',
    ]);
    expect(
      (await executionService({ catalog, dev: ['fake'] }).sandboxProviders()).map((e) => e.name),
    ).toEqual(['e2b', 'fake']);
  });
});
