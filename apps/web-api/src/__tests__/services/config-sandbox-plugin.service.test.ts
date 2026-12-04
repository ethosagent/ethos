// Plan 08 Wave 3 through config.get / config.update: `execution.sandbox.trustedPlugins`,
// `execution.sandbox.probe`, and a plugin provider's declared fields (`providerSettings`):
// validated server-side against the declaration (min, max, options; undeclared refused), a
// secret written to the vault at `execution/<pluginId>/<name>/<key>` and shown only as a
// preview, and every line round-tripped through an unrelated save.

import { join } from 'node:path';
import { parseConfigYaml } from '@ethosagent/config';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import type { SandboxProvider } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

const DATA = '/data';
const NAME = 'acme/cloud';
const REF = ['${', 'secrets:execution/acme/cloud/token', '}'].join('');

let storage: InMemoryStorage;
let secrets: InMemorySecretsResolver;
let service: ConfigService;

beforeEach(async () => {
  storage = new InMemoryStorage();
  secrets = new InMemorySecretsResolver();
  await storage.mkdir(DATA);
  await storage.write(
    join(DATA, 'config.yaml'),
    ['provider: anthropic', 'model: m', 'apiKey: sk-keep-this1', 'personality: p'].join('\n'),
  );
  const registry = new DefaultSandboxProviderRegistry();
  registry.register(NAME, () => ({}) as SandboxProvider, {
    settings: [
      { key: 'endpoint', label: 'Endpoint', kind: 'string' },
      { key: 'size', label: 'Size', kind: 'number', min: 1, max: 8 },
      { key: 'tier', label: 'Tier', kind: 'select', options: ['small', 'large'] },
      { key: 'token', label: 'Token', kind: 'secret' },
    ],
  });
  service = new ConfigService({
    config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
    secrets,
    sandboxProviders: () => registry,
  });
});

const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';

describe('ConfigService — plugin sandbox providers (plan 08 Wave 3)', () => {
  it('writes trustedPlugins and probe, and get reports them', async () => {
    await service.update({ executionSandbox: { trustedPlugins: ['acme', 'beta'], probe: true } });
    expect(await file()).toContain('execution.sandbox.trustedPlugins: acme,beta');
    expect(await file()).toContain('execution.sandbox.probe: true');
    expect((await service.get()).executionSandbox).toMatchObject({
      trustedPlugins: ['acme', 'beta'],
      probe: true,
    });
    await service.update({ executionSandbox: { trustedPlugins: null, probe: null } });
    expect((await service.get()).executionSandbox).toMatchObject({
      trustedPlugins: [],
      probe: false,
    });
  });

  it('refuses a malformed plugin id in trustedPlugins', async () => {
    await expect(
      service.update({ executionSandbox: { trustedPlugins: ['Acme/Cloud'] } }),
    ).rejects.toThrow(/execution\.sandbox\.trustedPlugins entry 'Acme\/Cloud'/);
  });

  it('declared fields round-trip; a secret is vaulted and only previewed', async () => {
    await service.update({
      executionSandbox: {
        providers: {
          [NAME]: {
            endpoint: 'http://127.0.0.1:9',
            size: '4',
            tier: 'large',
            token: 'tok-12345678',
          },
        },
      },
    });
    const text = await file();
    expect(text).toContain(`execution.sandbox.providers.${NAME}.endpoint`);
    expect(text).toContain(`execution.sandbox.providers.${NAME}.token: "${REF}"`);
    expect(text).not.toContain('tok-12345678');
    expect(await secrets.get('execution/acme/cloud/token')).toBe('tok-12345678');
    const got = (await service.get()).executionSandbox;
    expect(got.providerSettings[NAME]?.map((f) => f.key)).toEqual([
      'endpoint',
      'size',
      'tier',
      'token',
    ]);
    expect(got.providers[NAME]).toEqual({
      endpoint: 'http://127.0.0.1:9',
      size: '4',
      tier: 'large',
    });
    expect(got.providerPreviews[NAME]?.token).toMatch(/…/);

    // An unrelated save keeps every plugin line, and the boot parser reads them back.
    await service.update({ executionSandbox: { idleMinutes: 9 } });
    expect(await file()).toContain(`execution.sandbox.providers.${NAME}.tier: large`);
    const cfg = parseConfigYaml(await file());
    expect(cfg.executionSandbox?.providers?.[NAME]).toMatchObject({ tier: 'large', size: '4' });

    // Null clears the secret line; blank keeps it.
    await service.update({ executionSandbox: { providers: { [NAME]: { token: '' } } } });
    expect(await file()).toContain(`${NAME}.token`);
    await service.update({ executionSandbox: { providers: { [NAME]: { token: null } } } });
    expect(await file()).not.toContain(`${NAME}.token`);
  });

  it.each([
    [{ size: '9' }, /size must be at most 8/],
    [{ size: 'x' }, /size must be a number/],
    [{ tier: 'huge' }, /tier must be one of 'small', 'large'/],
    [{ colour: 'blue' }, /colour is not a setting acme\/cloud declares/],
    [
      { token: ['${', 'secrets:providers/anthropic/apiKey', '}'].join('') },
      /another secret is refused/,
    ],
  ])('validates server-side against the declaration %#', async (fields, why) => {
    await expect(
      service.update({ executionSandbox: { providers: { [NAME]: fields } } }),
    ).rejects.toThrow(why);
  });

  it('null clears an unclaimed (undeclared) key; undefined leaves every key alone', async () => {
    const path = join(DATA, 'config.yaml');
    await storage.write(
      path,
      `${await file()}\nexecution.sandbox.providers.${NAME}.colour: blue\n`,
    );
    await service.update({ executionSandbox: { providers: { [NAME]: { colour: undefined } } } });
    expect(await file()).toContain(`${NAME}.colour: blue`);
    await service.update({ executionSandbox: { providers: { [NAME]: { colour: null } } } });
    expect(await file()).not.toContain(`${NAME}.colour`);
  });

  it('refuses every field of a plugin provider that is not loaded', async () => {
    await expect(
      service.update({ executionSandbox: { providers: { 'other/box': { a: 'b' } } } }),
    ).rejects.toThrow(/no loaded plugin provider 'other\/box'/);
  });
});
