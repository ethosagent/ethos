// Plan 08-sandbox-providers Task 1.2 — the per-provider keys
// `execution.sandbox.providers.<name>.<field>`, starting with E2B (`apiKey`, `domain`,
// `template`): parse, bounds, the vault round trip, and what a provider factory receives.

import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  ethosDir,
  loadConfigStrict,
  parseConfigYaml,
  readRawConfig,
  resolveSandbox,
  SANDBOX_PROVIDER_FIELDS,
  sandboxDomainError,
  sandboxProviderFactoryConfig,
  sandboxSecretRefError,
  secretRefForConfigKey,
  validateNoPlaintextSecrets,
  writeConfig,
} from '../index';

const ref = (path: string) => ['${', 'secrets:', path, '}'].join('');
const base = ['provider: ollama', 'model: llama3.2', 'apiKey: sk', 'personality: p'];
const bootBase = [
  'provider: ollama',
  'model: llama3.2',
  `apiKey: ${ref('providers/ollama/apiKey')}`,
  'personality: p',
];
const parse = (...lines: string[]) => {
  const cfg = parseConfigYaml([...base, ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
};

describe('execution.sandbox.providers.e2b.*', () => {
  it('parses the key reference, the endpoint and the template', () => {
    const { cfg, errors, warnings } = parse(
      `execution.sandbox.providers.e2b.apiKey: ${ref('execution/e2b/api_key')}`,
      'execution.sandbox.providers.e2b.domain: e2b.eu.example',
      'execution.sandbox.providers.e2b.template: my-team/agent:v2',
    );
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(cfg.executionSandbox?.providers).toEqual({
      e2b: {
        apiKey: ref('execution/e2b/api_key'),
        domain: 'e2b.eu.example',
        template: 'my-team/agent:v2',
      },
    });
  });

  it.each([
    'execution.sandbox.providers.e2b.domain: *.example.com',
    'execution.sandbox.providers.e2b.domain: https://e2b.example',
    'execution.sandbox.providers.e2b.template: has space',
  ])('drops %s with a warning, never a parse error', (line) => {
    const { cfg, errors, warnings } = parse(line);
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(line.split(':')[0]);
  });

  it.each([
    'execution.sandbox.providers.e2b.region: eu',
    'execution.sandbox.providers.nope.domain: x.example',
  ])('claims %s as unread, with a notice', (line) => {
    const { cfg, warnings } = parse(line);
    expect(cfg.executionSandbox).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('has no effect')]);
  });

  it('a domain is a bare hostname', () => {
    expect(sandboxDomainError('e2b.app')).toBeNull();
    expect(sandboxDomainError('*.e2b.app')).not.toBeNull();
    expect(sandboxDomainError('e2b.app/path')).not.toBeNull();
  });

  it('every credential field names a vault ref under execution/<provider>/', () => {
    for (const [provider, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
      for (const [field, spec] of Object.entries(fields)) {
        const r = secretRefForConfigKey(`execution.sandbox.providers.${provider}.${field}`);
        if (spec.secret) expect(r, field).toMatch(new RegExp(`^execution/${provider}/`));
        else expect(r, field).toBeNull();
      }
    }
  });

  it('sandboxSecretRefError accepts a value or the key’s own ref, never another secret', () => {
    const key = 'execution.sandbox.providers.e2b.apiKey';
    expect(sandboxSecretRefError('e2b_plain', key)).toBeNull();
    expect(sandboxSecretRefError(ref('execution/e2b/api_key'), key)).toBeNull();
    expect(sandboxSecretRefError(ref('providers/0/api_key'), key)).toMatch(/another secret/);
    const env = 'execution.sandbox.env.GITHUB_TOKEN';
    expect(sandboxSecretRefError(ref('execution/sandbox/env/GITHUB_TOKEN'), env)).toBeNull();
    expect(sandboxSecretRefError(ref('execution/e2b/api_key'), env)).toMatch(/another secret/);
  });

  it('the factory config is the provider block minus its credentials', () => {
    const r = resolveSandbox({
      providers: { e2b: { apiKey: ref('execution/e2b/api_key'), domain: 'd.example' } },
    });
    expect(sandboxProviderFactoryConfig(r, 'e2b')).toEqual({ domain: 'd.example' });
    expect(sandboxProviderFactoryConfig(r, 'modal')).toEqual({});
  });

  it('round-trips through writeConfig and vaults a raw key at execution/e2b/api_key', async () => {
    const storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await storage.mkdir(ethosDir());
    await writeConfig(
      storage,
      {
        provider: 'ollama',
        model: 'llama3.2',
        apiKey: 'sk',
        personality: 'p',
        executionSandbox: {
          providers: { e2b: { apiKey: 'e2b_rawkeyvalue123456', domain: 'e2b.eu.example' } },
        },
      },
      secrets,
    );
    const raw = (await storage.read(join(ethosDir(), 'config.yaml'))) ?? '';
    expect(raw).toContain(
      `execution.sandbox.providers.e2b.apiKey: ${ref('execution/e2b/api_key')}`,
    );
    expect(raw).toContain('execution.sandbox.providers.e2b.domain: e2b.eu.example');
    expect(raw).not.toContain('e2b_rawkeyvalue123456');
    expect(await secrets.get('execution/e2b/api_key')).toBe('e2b_rawkeyvalue123456');
    expect((await readRawConfig(storage))?.executionSandbox?.providers).toEqual({
      e2b: { apiKey: ref('execution/e2b/api_key'), domain: 'e2b.eu.example' },
    });
  });

  it('refuses a literal key at boot and in the structural gate', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(ethosDir());
    await storage.write(
      join(ethosDir(), 'config.yaml'),
      [...bootBase, 'execution.sandbox.providers.e2b.apiKey: e2b_plaintext'].join('\n'),
    );
    await expect(loadConfigStrict(storage, new InMemorySecretsResolver())).rejects.toThrow(
      /executionSandbox\.providers\.e2b\.apiKey/,
    );
    expect(() =>
      validateNoPlaintextSecrets({ executionSandbox: { providers: { e2b: { apiKey: 'x' } } } }),
    ).toThrow(/plaintext secret/);
  });

  it('keeps the key reference unresolved at boot: the provider reads the vault itself', async () => {
    const storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await secrets.set('providers/ollama/apiKey', 'sk-test');
    await secrets.set('execution/e2b/api_key', 'resolved-e2b-key');
    await storage.mkdir(ethosDir());
    await storage.write(
      join(ethosDir(), 'config.yaml'),
      [...bootBase, `execution.sandbox.providers.e2b.apiKey: ${ref('execution/e2b/api_key')}`].join(
        '\n',
      ),
    );
    const loaded = await loadConfigStrict(storage, secrets);
    expect(JSON.stringify(loaded?.config)).not.toContain('resolved-e2b-key');
  });
});
