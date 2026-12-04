// Plan 08 Wave 4 (Task 4.2): `execution.sandbox.proxy.<NAME>.*` through config.get and
// config.update. Enabling is refused unless the binding exists and the selected provider can
// proxy credentials (the serving runtime's `credentialProxyOf`); grammar refusals use
// @ethosagent/config's words, which the web-contracts mirror repeats exactly.
import { join } from 'node:path';
import {
  defaultSandboxProxyPrefix as configDefaultPrefix,
  sandboxProxyHeaderError as configHeader,
  sandboxProxyHostError as configHost,
  sandboxProxyPrefixError as configPrefix,
  loadConfigStrict,
  SANDBOX_PROXY_DEFAULT_HEADER,
  SANDBOX_PROXY_MAX_HOSTS,
  SANDBOX_PROXY_MAX_PREFIX,
  SANDBOX_PROXY_REFUSED_HEADERS,
} from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import {
  defaultSandboxProxyPrefix,
  SandboxProxyDefaultHeader,
  SandboxProxyMaxHosts,
  SandboxProxyMaxPrefix,
  SandboxProxyRefusedHeaders,
  sandboxProxyHeaderError,
  sandboxProxyHostError,
  sandboxProxyPrefixError,
} from '@ethosagent/web-contracts';
import type { SandboxRuntime } from '@ethosagent/wiring';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

const DATA = '/data';
let storage: InMemoryStorage;
let secrets: InMemorySecretsResolver;
let canProxy: boolean | undefined;
const primed: string[][] = [];

function runtime(): SandboxRuntime {
  return {
    prime: async (names: readonly string[]) => {
      primed.push([...names]);
    },
    credentialProxyOf: () => canProxy,
    registry: undefined,
  } as unknown as SandboxRuntime;
}

const serviceWith = (rt: (() => SandboxRuntime | undefined) | undefined) =>
  new ConfigService({
    config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
    secrets,
    ...(rt ? { sandboxRuntime: rt } : {}),
  });

beforeEach(async () => {
  storage = new InMemoryStorage();
  secrets = new InMemorySecretsResolver();
  canProxy = true;
  primed.length = 0;
  await storage.mkdir(DATA);
  await storage.write(
    join(DATA, 'config.yaml'),
    ['provider: anthropic', 'model: m', 'apiKey: sk-keep-this1', 'personality: researcher'].join(
      '\n',
    ),
  );
});
const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';
const TOKEN = 'ghp_proxy_vaulted_value_1';
const enable = {
  provider: 'e2b',
  env: { GITHUB_TOKEN: TOKEN },
  proxy: { GITHUB_TOKEN: { enabled: true, hosts: ['api.github.com'] } },
};

describe('ConfigService — execution.sandbox.proxy.*', () => {
  it('writes the keys, reads them back resolved, and never returns the value', async () => {
    const service = serviceWith(runtime);
    await service.update({ executionSandbox: enable });
    const text = await file();
    expect(text).toContain('execution.sandbox.proxy.GITHUB_TOKEN.enabled: true');
    expect(text).toContain('execution.sandbox.proxy.GITHUB_TOKEN.hosts: api.github.com');
    expect(text).not.toContain(TOKEN);
    expect(primed).toEqual([['e2b']]);
    const got = await service.get();
    expect(got.executionSandbox.proxy).toEqual({
      GITHUB_TOKEN: {
        enabled: true,
        hosts: ['api.github.com'],
        header: 'Authorization',
        prefix: 'Bearer ',
        error: null,
      },
    });
    expect(JSON.stringify(got)).not.toContain(TOKEN);
  });

  it('refuses enabling on a provider that cannot proxy, and with no runtime at all', async () => {
    canProxy = false;
    await expect(serviceWith(runtime).update({ executionSandbox: enable })).rejects.toThrow(
      /cannot be enabled: sandbox provider 'e2b' cannot proxy credentials/,
    );
    await expect(serviceWith(undefined).update({ executionSandbox: enable })).rejects.toThrow(
      /no sandbox runtime to confirm/,
    );
    expect(await file()).not.toContain('execution.sandbox.proxy');
  });

  it('a later page save that carries the enabled entry is not refused', async () => {
    await serviceWith(runtime).update({ executionSandbox: enable });
    canProxy = false;
    await expect(
      serviceWith(runtime).update({
        executionSandbox: { proxy: { GITHUB_TOKEN: { enabled: true, hosts: ['api.github.com'] } } },
      }),
    ).resolves.toBeDefined();
  });

  it('refuses enabling without the env binding', async () => {
    await expect(
      serviceWith(runtime).update({
        executionSandbox: {
          provider: 'e2b',
          proxy: { NPM_TOKEN: { enabled: true, hosts: ['a.io'] } },
        },
      }),
    ).rejects.toThrow(/needs an execution.sandbox.env.NPM_TOKEN binding/);
  });

  it.each([
    [{ hosts: ['*'] }, /wildcards are refused/],
    [{ header: 'Cookie' }, /cannot be proxied/],
    [{ prefix: 'a\nb' }, /line break/],
  ])('refuses %j with config wording', async (fields, why) => {
    await expect(
      serviceWith(runtime).update({ executionSandbox: { proxy: { GITHUB_TOKEN: fields } } }),
    ).rejects.toThrow(why);
  });

  it('an empty prefix round-trips through the web writer and the boot parser', async () => {
    const service = serviceWith(runtime);
    await service.update({
      executionSandbox: {
        ...enable,
        proxy: { GITHUB_TOKEN: { ...enable.proxy.GITHUB_TOKEN, prefix: '' } },
      },
    });
    expect(await file()).toContain('execution.sandbox.proxy.GITHUB_TOKEN.prefix: ""');
    expect((await service.get()).executionSandbox.proxy.GITHUB_TOKEN?.prefix).toBe('');
    // An unrelated save rewrites the file; the empty prefix survives it.
    await service.update({ executionSandbox: { idleMinutes: 7 } });
    expect((await service.get()).executionSandbox.proxy.GITHUB_TOKEN?.prefix).toBe('');
    const prev = process.env.ETHOS_STATE_DIR;
    process.env.ETHOS_STATE_DIR = DATA;
    try {
      const loaded = await loadConfigStrict(storage, secrets);
      expect(loaded?.config.executionSandbox?.proxy?.GITHUB_TOKEN?.prefix).toBe('');
    } finally {
      if (prev === undefined) delete process.env.ETHOS_STATE_DIR;
      else process.env.ETHOS_STATE_DIR = prev;
    }
  });

  it('null removes the entry', async () => {
    const service = serviceWith(runtime);
    await service.update({ executionSandbox: enable });
    await service.update({ executionSandbox: { proxy: { GITHUB_TOKEN: null } } });
    expect(await file()).not.toContain('execution.sandbox.proxy');
  });
});

describe('the web-contracts proxy mirror (same words as @ethosagent/config)', () => {
  it('constants and messages agree', () => {
    expect(SandboxProxyDefaultHeader).toBe(SANDBOX_PROXY_DEFAULT_HEADER);
    expect(SandboxProxyMaxHosts).toBe(SANDBOX_PROXY_MAX_HOSTS);
    expect(SandboxProxyMaxPrefix).toBe(SANDBOX_PROXY_MAX_PREFIX);
    expect([...SandboxProxyRefusedHeaders]).toEqual([...SANDBOX_PROXY_REFUSED_HEADERS]);
    for (const h of ['api.github.com', '*', '*.x.com', 'localhost', 'A.com', 'a..b']) {
      expect(sandboxProxyHostError(h), h).toBe(configHost(h));
    }
    for (const h of ['Authorization', 'x-api-key', 'Host', 'cookie', 'bad header', 'TE']) {
      expect(sandboxProxyHeaderError(h), h).toBe(configHeader(h));
    }
    for (const p of ['', 'Bearer ', 'a\r\nb', 'x'.repeat(65)]) {
      expect(sandboxProxyPrefixError(p), p).toBe(configPrefix(p));
    }
    for (const h of ['Authorization', 'authorization', 'x-api-key']) {
      expect(defaultSandboxProxyPrefix(h)).toBe(configDefaultPrefix(h));
    }
  });
});
