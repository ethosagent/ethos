// Plan 08-sandbox-providers Tasks 1.3 and 1.4 — `execution.sandbox.workloads` and the git
// seed keys `execution.sandbox.seed.git.{url,ref,depth,tokenSecret}` and
// `execution.sandbox.seed.reuseSnapshot`: parse, URL/ref grammar, defaults, the vault round
// trip of the clone token, and serialisation.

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
  SANDBOX_SEED_TOKEN_REF,
  SANDBOX_WORKLOADS,
  sandboxSeedRefError,
  sandboxSeedUrlError,
  secretRefForConfigKey,
  validateNoPlaintextSecrets,
  writeConfig,
} from '../index';

const ref = (path: string) => ['${', 'secrets:', path, '}'].join('');
const base = ['provider: ollama', 'model: llama3.2', 'apiKey: sk', 'personality: p'];
const parse = (...lines: string[]) => {
  const cfg = parseConfigYaml([...base, ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
};

describe('execution.sandbox.workloads', () => {
  it('defaults to all four kinds (plan 08 S8)', () => {
    expect(resolveSandbox(undefined).workloads).toEqual(['goals', 'evals', 'jobs', 'chat']);
    expect(SANDBOX_WORKLOADS).toEqual(['goals', 'evals', 'jobs', 'chat']);
  });

  it('parses a comma list', () => {
    const { cfg, warnings } = parse('execution.sandbox.workloads: goals, chat');
    expect(warnings).toEqual([]);
    expect(cfg.executionSandbox?.workloads).toEqual(['goals', 'chat']);
    expect(resolveSandbox(cfg.executionSandbox).workloads).toEqual(['goals', 'chat']);
  });

  it('drops an unknown kind with a warning and keeps the rest', () => {
    const { cfg, errors, warnings } = parse('execution.sandbox.workloads: goals,tasks');
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox?.workloads).toEqual(['goals']);
    expect(warnings).toEqual([expect.stringContaining('execution.sandbox.workloads')]);
  });

  it('a list with no valid kind falls back to the default, with a warning', () => {
    const { cfg, warnings } = parse('execution.sandbox.workloads: nope');
    expect(cfg.executionSandbox?.workloads).toBeUndefined();
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('execution.sandbox.seed.*', () => {
  it('parses url, ref, depth, the token reference and reuseSnapshot', () => {
    const { cfg, errors, warnings } = parse(
      'execution.sandbox.seed.git.url: https://github.com/acme/app.git',
      'execution.sandbox.seed.git.ref: release/1.2',
      'execution.sandbox.seed.git.depth: 20',
      `execution.sandbox.seed.git.tokenSecret: ${ref(SANDBOX_SEED_TOKEN_REF)}`,
      'execution.sandbox.seed.reuseSnapshot: false',
    );
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(cfg.executionSandbox?.seed).toEqual({
      git: {
        url: 'https://github.com/acme/app.git',
        ref: 'release/1.2',
        depth: 20,
        tokenSecret: ref('execution/sandbox/git_token'),
      },
      reuseSnapshot: false,
    });
  });

  it('defaults: ref main, depth 1, reuseSnapshot true; no url means no seed', () => {
    expect(resolveSandbox(undefined).seed).toBeUndefined();
    expect(resolveSandbox({ seed: { git: { url: 'git@github.com:a/b.git' } } }).seed).toEqual({
      url: 'git@github.com:a/b.git',
      ref: 'main',
      depth: 1,
      tokenSecret: undefined,
      reuseSnapshot: true,
    });
  });

  it.each([
    ['https://user:pw@github.com/a/b.git', /credentials/],
    ['https://tok@github.com/a/b.git', /credentials/],
    ['file:///etc/passwd', /https/],
    ['/srv/repo.git', /https/],
    ['--upload-pack=touch /tmp/x', /https/],
    ['-oProxyCommand=x@host:path', /https/],
    ['ext::sh -c touch% /tmp/x', /https/],
    ['http://github.com/a/b.git', /https/],
  ])('refuses the url %s', (url, why) => {
    expect(sandboxSeedUrlError(url)).toMatch(why);
    const { cfg, errors, warnings } = parse(`execution.sandbox.seed.git.url: ${url}`);
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox?.seed).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('execution.sandbox.seed.git.url')]);
  });

  it.each([
    'https://github.com/acme/app.git',
    'ssh://git@github.com/acme/app.git',
    'git@github.com:acme/app.git',
  ])('accepts the url %s', (url) => expect(sandboxSeedUrlError(url)).toBeNull());

  it.each(['--upload-pack=x', '-b', 'a..b', 'has space', 'x;rm'])('refuses the ref %s', (r) =>
    expect(sandboxSeedRefError(r)).not.toBeNull(),
  );

  it.each(['main', 'release/1.2', 'v1.0.0', 'a'.repeat(40)])('accepts the ref %s', (r) =>
    expect(sandboxSeedRefError(r)).toBeNull(),
  );

  it('clamps depth to 1-1000', () => {
    const { cfg, warnings } = parse('execution.sandbox.seed.git.depth: 5000');
    expect(cfg.executionSandbox?.seed?.git?.depth).toBe(1000);
    expect(warnings).toEqual([expect.stringContaining('1-1000')]);
  });

  it('the clone token lives at execution/sandbox/git_token', () => {
    expect(secretRefForConfigKey('execution.sandbox.seed.git.tokenSecret')).toBe(
      'execution/sandbox/git_token',
    );
  });

  it('refuses a literal token in the structural gate', () => {
    expect(() =>
      validateNoPlaintextSecrets({
        executionSandbox: { seed: { git: { tokenSecret: 'ghp_plaintexttoken' } } },
      }),
    ).toThrow(/plaintext secret/);
  });

  it('round-trips through writeConfig and vaults a raw token', async () => {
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
          workloads: ['goals', 'jobs'],
          seed: {
            git: {
              url: 'https://github.com/a/b.git',
              ref: 'dev',
              depth: 3,
              tokenSecret: 'ghp_raw',
            },
            reuseSnapshot: false,
          },
        },
      },
      secrets,
    );
    const raw = (await storage.read(join(ethosDir(), 'config.yaml'))) ?? '';
    expect(raw).toContain('execution.sandbox.workloads: goals,jobs');
    expect(raw).toContain('execution.sandbox.seed.git.url: https://github.com/a/b.git');
    expect(raw).toContain(`execution.sandbox.seed.git.tokenSecret: ${ref(SANDBOX_SEED_TOKEN_REF)}`);
    expect(raw).toContain('execution.sandbox.seed.reuseSnapshot: false');
    expect(raw).not.toContain('ghp_raw');
    expect(await secrets.get(SANDBOX_SEED_TOKEN_REF)).toBe('ghp_raw');
    const back = (await readRawConfig(storage))?.executionSandbox;
    expect(back?.workloads).toEqual(['goals', 'jobs']);
    expect(back?.seed).toEqual({
      git: {
        url: 'https://github.com/a/b.git',
        ref: 'dev',
        depth: 3,
        tokenSecret: ref(SANDBOX_SEED_TOKEN_REF),
      },
      reuseSnapshot: false,
    });
  });

  it('keeps the token reference unresolved at boot: the seed engine reads the vault per create', async () => {
    const storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await secrets.set('providers/ollama/apiKey', 'sk-test');
    await secrets.set(SANDBOX_SEED_TOKEN_REF, 'resolved-git-token');
    await storage.mkdir(ethosDir());
    await storage.write(
      join(ethosDir(), 'config.yaml'),
      [
        'provider: ollama',
        'model: llama3.2',
        `apiKey: ${ref('providers/ollama/apiKey')}`,
        'personality: p',
        'execution.sandbox.seed.git.url: https://github.com/a/b.git',
        `execution.sandbox.seed.git.tokenSecret: ${ref(SANDBOX_SEED_TOKEN_REF)}`,
      ].join('\n'),
    );
    const loaded = await loadConfigStrict(storage, secrets);
    expect(JSON.stringify(loaded?.config)).not.toContain('resolved-git-token');
  });
});
