import { join } from 'node:path';
import { loadConfigStrict } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

// Plan 08-sandbox-providers Tasks 1.3 and 1.4: `execution.sandbox.workloads` and
// `execution.sandbox.seed.*` (tokenSecret write-only with a preview) through config.get and
// config.update.

const DATA = '/data';
const TOKEN_REF = ['${', 'secrets:execution/sandbox/git_token', '}'].join('');
const RAW_TOKEN = 'ghp_realtokenvalue_abcd1234';
const URL = 'https://github.com/acme/app.git';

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
const sandbox = async () => (await service.get()).executionSandbox;

describe('ConfigService — execution.sandbox.workloads', () => {
  it('get reports the default (all four kinds)', async () => {
    expect((await sandbox()).workloads).toEqual(['goals', 'evals', 'jobs', 'chat']);
  });

  it('round-trips a selection; null restores the default', async () => {
    await service.update({ executionSandbox: { workloads: ['goals', 'chat'] } });
    expect(await file()).toContain('execution.sandbox.workloads: goals,chat');
    expect((await sandbox()).workloads).toEqual(['goals', 'chat']);
    await service.update({ executionSandbox: { workloads: null } });
    expect(await file()).not.toContain('execution.sandbox.workloads');
    expect((await sandbox()).workloads).toEqual(['goals', 'evals', 'jobs', 'chat']);
  });

  it.each([[[]], [['tasks']]])('refuses %j before writing', async (workloads) => {
    await expect(
      service.update({ executionSandbox: { workloads: workloads as never } }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining('execution.sandbox.workloads'),
    });
    expect(await file()).not.toContain('execution.sandbox');
  });
});

describe('ConfigService — execution.sandbox.seed.*', () => {
  it('get reports the defaults with no url', async () => {
    expect((await sandbox()).seed).toEqual({
      url: null,
      ref: 'main',
      depth: 1,
      tokenSecretPreview: null,
      reuseSnapshot: true,
    });
  });

  it('vaults the token at execution/sandbox/git_token and returns only a preview', async () => {
    await service.update({
      executionSandbox: {
        seed: { url: URL, ref: 'dev', depth: 5, tokenSecret: RAW_TOKEN, reuseSnapshot: false },
      },
    });
    const written = await file();
    expect(written).toContain(URL);
    expect(written).toContain(`execution.sandbox.seed.git.tokenSecret: "${TOKEN_REF}"`);
    expect(written).toContain('execution.sandbox.seed.reuseSnapshot: false');
    expect(written).not.toContain(RAW_TOKEN);
    expect(await secrets.get('execution/sandbox/git_token')).toBe(RAW_TOKEN);
    const read = await service.get();
    expect(read.executionSandbox.seed).toEqual({
      url: URL,
      ref: 'dev',
      depth: 5,
      tokenSecretPreview: 'ghp…1234',
      reuseSnapshot: false,
    });
    expect(JSON.stringify(read)).not.toContain(RAW_TOKEN);
  });

  it('the written file boots and keeps the token as a reference', async () => {
    await service.update({ executionSandbox: { seed: { url: URL, tokenSecret: RAW_TOKEN } } });
    const prev = process.env.ETHOS_STATE_DIR;
    process.env.ETHOS_STATE_DIR = DATA;
    try {
      const loaded = await loadConfigStrict(storage, secrets);
      expect(loaded?.parseErrors).toEqual([]);
      expect(loaded?.config.executionSandbox?.seed?.git?.tokenSecret).toBe(TOKEN_REF);
      expect(loaded?.config.executionSandbox?.seed?.git?.url).toBe(URL);
    } finally {
      if (prev === undefined) delete process.env.ETHOS_STATE_DIR;
      else process.env.ETHOS_STATE_DIR = prev;
    }
  });

  it('a blank token keeps the stored one', async () => {
    await service.update({ executionSandbox: { seed: { url: URL, tokenSecret: RAW_TOKEN } } });
    await service.update({ executionSandbox: { seed: { tokenSecret: '', ref: 'next' } } });
    expect(await file()).toContain(TOKEN_REF);
    expect(await secrets.get('execution/sandbox/git_token')).toBe(RAW_TOKEN);
    expect((await sandbox()).seed.ref).toBe('next');
  });

  it('null clears the token line and deletes the vault entry; null clears the url', async () => {
    await service.update({ executionSandbox: { seed: { url: URL, tokenSecret: RAW_TOKEN } } });
    await service.update({ executionSandbox: { seed: { url: null, tokenSecret: null } } });
    expect(await file()).not.toContain('execution.sandbox.seed');
    expect(await secrets.get('execution/sandbox/git_token')).toBeNull();
    expect((await sandbox()).seed.tokenSecretPreview).toBeNull();
  });

  it('refuses a token that points at another vault entry', async () => {
    await expect(
      service.update({
        executionSandbox: {
          seed: { tokenSecret: ['${', 'secrets:providers/anthropic/apiKey', '}'].join('') },
        },
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(await file()).not.toContain('execution.sandbox');
  });

  it.each([
    [{ url: 'https://user:pw@github.com/a/b.git' }, 'execution.sandbox.seed.git.url'],
    [{ url: 'file:///etc/passwd' }, 'execution.sandbox.seed.git.url'],
    [{ url: '--upload-pack=x' }, 'execution.sandbox.seed.git.url'],
    [{ ref: '--upload-pack=x' }, 'execution.sandbox.seed.git.ref'],
    [{ ref: 'a..b' }, 'execution.sandbox.seed.git.ref'],
    [{ depth: 0 }, 'execution.sandbox.seed.git.depth'],
    [{ depth: 1001 }, 'execution.sandbox.seed.git.depth'],
  ])('refuses %o before writing, naming the key', async (seed, key) => {
    await expect(service.update({ executionSandbox: { seed } })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining(key),
    });
    expect(await file()).not.toContain('execution.sandbox');
  });
});
