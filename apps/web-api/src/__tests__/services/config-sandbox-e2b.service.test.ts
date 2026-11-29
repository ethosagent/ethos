import { join } from 'node:path';
import { loadConfigStrict } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

// Plan 08-sandbox-providers Task 1.2: `execution.sandbox.providers.e2b.*` (apiKey write-only
// with a preview, domain, template) through config.get and config.update.

const DATA = '/data';
const KEY_REF = ['${', 'secrets:execution/e2b/api_key', '}'].join('');
const RAW_KEY = 'e2b_realkeyvalue_abcd1234';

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
  await storage.write(
    join(DATA, 'config.yaml'),
    ['provider: anthropic', 'model: m', 'apiKey: sk-keep-this1', 'personality: researcher'].join(
      '\n',
    ),
  );
});
const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';
// The generic wire shape (`providers` + `providerPreviews`), folded back into one E2B view.
const e2bOf = (s: Awaited<ReturnType<typeof service.get>>['executionSandbox']) => ({
  apiKeyPreview: s.providerPreviews.e2b?.apiKey ?? null,
  domain: s.providers.e2b?.domain ?? null,
  template: s.providers.e2b?.template ?? null,
});
const e2b = async () => e2bOf((await service.get()).executionSandbox);

describe('ConfigService — execution.sandbox.providers.e2b.*', () => {
  it('get reports nothing set by default', async () => {
    expect(await e2b()).toEqual({ apiKeyPreview: null, domain: null, template: null });
  });

  it('vaults the key at execution/e2b/api_key and returns only a preview', async () => {
    await service.update({
      executionSandbox: {
        providers: { e2b: { apiKey: RAW_KEY, domain: 'e2b.eu.example', template: 'agent:v2' } },
      },
    });
    const written = await file();
    expect(written).toContain(`execution.sandbox.providers.e2b.apiKey: "${KEY_REF}"`);
    expect(written).toContain('execution.sandbox.providers.e2b.domain: e2b.eu.example');
    expect(written).toContain('execution.sandbox.providers.e2b.template: "agent:v2"');
    expect(written).not.toContain(RAW_KEY);
    expect(await secrets.get('execution/e2b/api_key')).toBe(RAW_KEY);
    const read = await service.get();
    expect(read.executionSandbox.providers.e2b).not.toHaveProperty('apiKey');
    expect(e2bOf(read.executionSandbox)).toEqual({
      apiKeyPreview: 'e2b…1234',
      domain: 'e2b.eu.example',
      template: 'agent:v2',
    });
    expect(JSON.stringify(read)).not.toContain(RAW_KEY);
  });

  it('the written file boots: the loader accepts it and keeps the reference', async () => {
    await service.update({ executionSandbox: { providers: { e2b: { apiKey: RAW_KEY } } } });
    const prev = process.env.ETHOS_STATE_DIR;
    process.env.ETHOS_STATE_DIR = DATA;
    try {
      const loaded = await loadConfigStrict(storage, secrets);
      expect(loaded?.parseErrors).toEqual([]);
      expect(loaded?.config.executionSandbox?.providers?.e2b?.apiKey).toBe(KEY_REF);
    } finally {
      if (prev === undefined) delete process.env.ETHOS_STATE_DIR;
      else process.env.ETHOS_STATE_DIR = prev;
    }
  });

  it('a blank key keeps the stored one', async () => {
    await service.update({ executionSandbox: { providers: { e2b: { apiKey: RAW_KEY } } } });
    await service.update({
      executionSandbox: { providers: { e2b: { apiKey: '', domain: 'd.example' } } },
    });
    expect(await file()).toContain(KEY_REF);
    expect(await secrets.get('execution/e2b/api_key')).toBe(RAW_KEY);
    expect((await e2b()).domain).toBe('d.example');
  });

  it('null clears the key line and deletes the vault entry; null clears domain/template', async () => {
    await service.update({
      executionSandbox: { providers: { e2b: { apiKey: RAW_KEY, domain: 'd.example' } } },
    });
    await service.update({
      executionSandbox: { providers: { e2b: { apiKey: null, domain: null } } },
    });
    expect(await file()).not.toContain('execution.sandbox.providers.e2b');
    expect(await secrets.get('execution/e2b/api_key')).toBeNull();
    expect(await e2b()).toEqual({ apiKeyPreview: null, domain: null, template: null });
  });

  it('refuses a key that points at another vault entry', async () => {
    await expect(
      service.update({
        executionSandbox: {
          providers: {
            e2b: { apiKey: ['${', 'secrets:providers/anthropic/apiKey', '}'].join('') },
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(await file()).not.toContain('execution.sandbox.providers');
  });

  it.each([
    [{ domain: '*.e2b.app' }, 'execution.sandbox.providers.e2b.domain'],
    [{ domain: 'https://e2b.app' }, 'execution.sandbox.providers.e2b.domain'],
    [{ template: 'has space' }, 'execution.sandbox.providers.e2b.template'],
  ])('refuses %o before writing, naming the key', async (fields, key) => {
    await expect(
      service.update({ executionSandbox: { providers: { e2b: fields } } }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: expect.stringContaining(key) });
    expect(await file()).not.toContain('execution.sandbox');
  });
});
