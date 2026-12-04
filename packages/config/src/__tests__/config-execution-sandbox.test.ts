// Plan 08-sandbox-providers Task 0.10 — the `execution.sandbox.*` and `execution.remote` keys:
// defaults, bounds, unknown-key handling, the vault round trip and the secret-ref scheme.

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
  SANDBOX_DEFAULTS,
  SANDBOX_MAX_COST_USD,
  sandboxEnvNameError,
  sandboxHostError,
  sandboxProviderNameError,
  sandboxRegionError,
  sandboxTemplateError,
  secretRefForConfigKey,
  validateNoPlaintextSecrets,
  writeConfig,
} from '../index';

function ref(path: string): string {
  return ['${', 'secrets:', path, '}'].join('');
}

const base = ['provider: ollama', 'model: llama3.2', 'apiKey: sk', 'personality: p'];
// The boot-path tests run the plaintext gate, which also checks the top-level key.
const bootBase = [
  'provider: ollama',
  'model: llama3.2',
  `apiKey: ${ref('providers/ollama/apiKey')}`,
  'personality: p',
];

function parse(...lines: string[]) {
  const cfg = parseConfigYaml([...base, ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
}

describe('execution.sandbox config', () => {
  it('is absent by default and resolves to the documented defaults', () => {
    const { cfg, errors, warnings } = parse();
    expect(cfg.executionSandbox).toBeUndefined();
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(resolveSandbox(cfg.executionSandbox)).toEqual({
      remote: 'ssh',
      provider: undefined,
      for: {},
      idleMinutes: 5,
      backstopExtraMinutes: 5,
      retainHours: 24,
      snapshotTtlHours: 168,
      maxCostUsd: undefined,
      activityBufferLines: 500,
      egressAllow: undefined,
      region: undefined,
      template: undefined,
      cpu: 2,
      memoryMb: 4096,
      env: {},
      proxy: {},
      providers: {},
      workloads: ['goals', 'evals', 'jobs', 'chat'],
      trustedPlugins: [],
      probe: false,
      seed: undefined,
    });
    expect(SANDBOX_DEFAULTS.idleMinutes).toBe(5);
  });

  it('derives the snapshot TTL from retainHours (x7, clamped to 1-8760) unless set', () => {
    expect(resolveSandbox({ retainHours: 10 }).snapshotTtlHours).toBe(70);
    expect(resolveSandbox({ retainHours: 0 }).snapshotTtlHours).toBe(1);
    expect(resolveSandbox({ retainHours: 8760 }).snapshotTtlHours).toBe(8760);
    expect(resolveSandbox({ retainHours: 10, snapshotTtlHours: 3 }).snapshotTtlHours).toBe(3);
  });

  it('parses every Wave 0 key', () => {
    const { cfg, errors, warnings } = parse(
      'execution.remote: sandbox',
      'execution.sandbox.provider: e2b',
      'execution.sandbox.for.researcher: acme/cloud',
      'execution.sandbox.for.engineer: fake',
      'execution.sandbox.idleMinutes: 10',
      'execution.sandbox.backstopExtraMinutes: 7',
      'execution.sandbox.retainHours: 48',
      'execution.sandbox.snapshotTtlHours: 100',
      'execution.sandbox.maxCostUsd: 2.5',
      'execution.sandbox.egress.allow: github.com, *.npmjs.org',
      'execution.sandbox.region: us-east-1',
      'execution.sandbox.template: base',
      'execution.sandbox.cpu: 4',
      'execution.sandbox.memoryMb: 8192',
      `execution.sandbox.env.GITHUB_TOKEN: ${ref('execution/sandbox/env/GITHUB_TOKEN')}`,
    );
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(cfg.executionSandbox).toEqual({
      remote: 'sandbox',
      provider: 'e2b',
      for: { researcher: 'acme/cloud', engineer: 'fake' },
      idleMinutes: 10,
      backstopExtraMinutes: 7,
      retainHours: 48,
      snapshotTtlHours: 100,
      maxCostUsd: 2.5,
      egress: { allow: ['github.com', '*.npmjs.org'] },
      region: 'us-east-1',
      template: 'base',
      cpu: 4,
      memoryMb: 8192,
      env: { GITHUB_TOKEN: ref('execution/sandbox/env/GITHUB_TOKEN') },
    });
  });

  it.each([
    ['execution.sandbox.idleMinutes: 1', 'idleMinutes', 2],
    ['execution.sandbox.idleMinutes: 500', 'idleMinutes', 120],
    ['execution.sandbox.backstopExtraMinutes: 0', 'backstopExtraMinutes', 1],
    ['execution.sandbox.backstopExtraMinutes: 61', 'backstopExtraMinutes', 60],
    ['execution.sandbox.retainHours: 9000', 'retainHours', 8760],
    ['execution.sandbox.snapshotTtlHours: 0', 'snapshotTtlHours', 1],
    ['execution.sandbox.cpu: 9', 'cpu', 8],
    ['execution.sandbox.memoryMb: 100', 'memoryMb', 512],
    ['execution.sandbox.memoryMb: 70000', 'memoryMb', 65_536],
  ] as const)('clamps %s to %s with a warning', (line, field, clamped) => {
    const { cfg, errors, warnings } = parse(line);
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox?.[field]).toBe(clamped);
    expect(warnings).toEqual([expect.stringContaining(`execution.sandbox.${field}`)]);
  });

  it.each([
    'execution.sandbox.idleMinutes: soon',
    'execution.sandbox.retainHours: forever',
    'execution.sandbox.cpu: 1.5',
    'execution.sandbox.maxCostUsd: 0',
    'execution.sandbox.maxCostUsd: free',
    'execution.sandbox.provider: Not A Provider',
    'execution.sandbox.region: -bad',
    'execution.sandbox.template: has space',
    'execution.sandbox.for.researcher: Not A Provider',
  ])('drops %s with a warning and never as a parse error', (line) => {
    const { cfg, errors, warnings } = parse(line);
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(line.split(':')[0]);
  });

  it('warns on execution.remote: banana and keeps the ssh default', () => {
    const { cfg, errors, warnings } = parse('execution.remote: banana');
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox).toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(/execution\.remote: invalid value 'banana'/)]);
    expect(resolveSandbox(cfg.executionSandbox).remote).toBe('ssh');
  });

  it('accepts execution.remote: ssh', () => {
    expect(parse('execution.remote: ssh').cfg.executionSandbox).toEqual({ remote: 'ssh' });
  });

  it('keeps valid egress hosts and drops invalid ones with a warning', () => {
    const { cfg, warnings } = parse(
      'execution.sandbox.egress.allow: github.com, bad host, 10.0.0.1/8',
    );
    expect(cfg.executionSandbox?.egress?.allow).toEqual(['github.com']);
    expect(warnings).toHaveLength(2);
    expect(sandboxHostError('*.example.com')).toBeNull();
    expect(sandboxHostError('example.com')).toBeNull();
    expect(sandboxHostError('*')).not.toBeNull();
    expect(sandboxHostError('a/b')).not.toBeNull();
  });

  it('claims an unknown execution.sandbox.* key as unread, with a notice', () => {
    const { cfg, warnings } = parse('execution.sandbox.bogus: 1');
    expect(cfg.executionSandbox).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining("'execution.sandbox.bogus' has no effect")]);
  });

  it('drops a lower-case env name instead of claiming it', () => {
    const { cfg, warnings } = parse('execution.sandbox.env.lower: x');
    expect(cfg.executionSandbox).toBeUndefined();
    expect(warnings).toEqual([
      expect.stringContaining("'execution.sandbox.env.lower' has no effect"),
    ]);
  });

  it.each([
    'PATH',
    'HOME',
    'SHELL',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'LD_AUDIT',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'NODE_OPTIONS',
    'BASH_ENV',
    'ENV',
    'PYTHONPATH',
    'PYTHONSTARTUP',
    'IFS',
    'PROMPT_COMMAND',
    'GIT_SSH_COMMAND',
    'GIT_CONFIG_GLOBAL',
    'GIT_EXEC_PATH',
    'ETHOS_GIT_TOKEN',
  ])('drops the reserved env name %s with a warning naming the key', (name) => {
    const { cfg, warnings } = parse(
      `execution.sandbox.env.${name}: ${ref(`execution/sandbox/env/${name}`)}`,
      `execution.sandbox.env.GITHUB_TOKEN: ${ref('execution/sandbox/env/GITHUB_TOKEN')}`,
    );
    expect(cfg.executionSandbox?.env).toEqual({
      GITHUB_TOKEN: ref('execution/sandbox/env/GITHUB_TOKEN'),
    });
    expect(warnings).toEqual([
      expect.stringMatching(new RegExp(`^execution\\.sandbox\\.env\\.${name}: .*reserved`)),
    ]);
  });

  it('accepts ordinary env names that merely contain a reserved word', () => {
    for (const name of ['MY_PATH', 'HOMEBREW_TOKEN', 'NPM_TOKEN', 'LDAP_PASSWORD', 'ENVIRONMENT']) {
      expect(sandboxEnvNameError(name)).toBeNull();
    }
    expect(sandboxEnvNameError('lower')).toMatch(/UPPER_SNAKE_CASE/);
    expect(sandboxEnvNameError('LD_PRELOAD')).toMatch(/reserved/);
  });

  it('leaves docker, ssh and the flags where they were', () => {
    const { cfg, errors } = parse(
      'execution.allowLocalFallback: true',
      'execution.containerized: true',
      'execution.docker.cpu: 3',
      'execution.ssh.host: build-01',
      'execution.sandbox.provider: e2b',
    );
    expect(errors).toEqual([]);
    expect(cfg.execution).toEqual({
      allowLocalFallback: true,
      containerized: true,
      docker: { cpu: 3 },
      ssh: { host: 'build-01' },
    });
    expect(cfg.executionSandbox).toEqual({ provider: 'e2b' });
  });

  it('round-trips every key through writeConfig', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(ethosDir());
    const original = {
      provider: 'ollama',
      model: 'llama3.2',
      apiKey: 'sk',
      personality: 'p',
      executionSandbox: {
        remote: 'sandbox' as const,
        provider: 'e2b',
        for: { researcher: 'acme/cloud' },
        idleMinutes: 10,
        backstopExtraMinutes: 7,
        retainHours: 0,
        snapshotTtlHours: 100,
        maxCostUsd: 2.5,
        egress: { allow: ['github.com', '*.npmjs.org'] },
        region: 'us-east-1',
        template: 'base',
        cpu: 4,
        memoryMb: 8192,
      },
    };
    await writeConfig(storage, original, new InMemorySecretsResolver());
    const raw = await storage.read(join(ethosDir(), 'config.yaml'));
    expect(raw).toContain('execution.remote: sandbox');
    expect(raw).toContain('execution.sandbox.retainHours: 0');
    expect(raw).toContain('execution.sandbox.egress.allow: github.com,*.npmjs.org');
    expect(raw).toContain('execution.sandbox.for.researcher: acme/cloud');
    const back = await readRawConfig(storage);
    expect(back?.executionSandbox).toEqual(original.executionSandbox);
  });

  it('vaults a raw env value at write and stores only the reference', async () => {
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
        executionSandbox: { env: { GITHUB_TOKEN: 'ghp_realtokenvalue' } },
      },
      secrets,
    );
    const raw = (await storage.read(join(ethosDir(), 'config.yaml'))) ?? '';
    expect(raw).toContain(
      `execution.sandbox.env.GITHUB_TOKEN: ${ref('execution/sandbox/env/GITHUB_TOKEN')}`,
    );
    expect(raw).not.toContain('ghp_realtokenvalue');
    expect(await secrets.get('execution/sandbox/env/GITHUB_TOKEN')).toBe('ghp_realtokenvalue');
  });

  it('refuses a literal env value at boot and in the structural gate', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(ethosDir());
    await storage.write(
      join(ethosDir(), 'config.yaml'),
      [...bootBase, 'execution.sandbox.env.PLAIN: hunter2'].join('\n'),
    );
    await expect(loadConfigStrict(storage, new InMemorySecretsResolver())).rejects.toThrow(
      /executionSandbox\.env\.PLAIN/,
    );
    expect(() =>
      validateNoPlaintextSecrets({ executionSandbox: { env: { PLAIN: 'hunter2' } } }),
    ).toThrow(/plaintext secret/);
    expect(() =>
      validateNoPlaintextSecrets({
        executionSandbox: { env: { OK: ref('execution/sandbox/env/OK') } },
      }),
    ).not.toThrow();
  });

  it('keeps env references unresolved at boot so the value is read per exec, not held in memory', async () => {
    const storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await secrets.set('providers/ollama/apiKey', 'sk-test');
    await secrets.set('execution/sandbox/env/OK', 'resolved-value');
    await storage.mkdir(ethosDir());
    await storage.write(
      join(ethosDir(), 'config.yaml'),
      [...bootBase, `execution.sandbox.env.OK: ${ref('execution/sandbox/env/OK')}`].join('\n'),
    );
    const loaded = await loadConfigStrict(storage, secrets);
    expect(loaded?.config.executionSandbox?.env).toEqual({
      OK: ref('execution/sandbox/env/OK'),
    });
    // The plaintext is nowhere on the loaded config object: it is read per exec.
    expect(JSON.stringify(loaded?.config)).not.toContain('resolved-value');
  });

  it('names the vault ref of every sandbox credential key (O5)', () => {
    expect(secretRefForConfigKey('execution.sandbox.env.GITHUB_TOKEN')).toBe(
      'execution/sandbox/env/GITHUB_TOKEN',
    );
    expect(secretRefForConfigKey('execution.sandbox.providers.e2b.apiKey')).toBe(
      'execution/e2b/api_key',
    );
    expect(secretRefForConfigKey('execution.sandbox.providers.modal.tokenId')).toBe(
      'execution/modal/token_id',
    );
    expect(secretRefForConfigKey('execution.sandbox.providers.modal.tokenSecret')).toBe(
      'execution/modal/token_secret',
    );
    expect(secretRefForConfigKey('execution.sandbox.providers.agentcore.accessKeyId')).toBe(
      'execution/agentcore/access_key_id',
    );
    expect(secretRefForConfigKey('execution.sandbox.providers.agentcore.secretAccessKey')).toBe(
      'execution/agentcore/secret_access_key',
    );
    expect(secretRefForConfigKey('execution.sandbox.providers.fly-machines.apiToken')).toBe(
      'execution/fly-machines/api_token',
    );
    // A plugin provider's secret is its declared field's (plan 08 Task 3.4): the ref minter names
    // none, and apps/web-api vaults it at `execution/<pluginId>/<name>/<key>`.
    expect(secretRefForConfigKey('execution.sandbox.providers.acme/cloud.apiKey')).toBeNull();
    expect(secretRefForConfigKey('execution.sandbox.providers.e2b.domain')).toBeNull();
  });
});

describe('sandbox text and cost bounds (one definition for the parser and the web write path)', () => {
  it('region and template errors', () => {
    expect(sandboxRegionError('us-east-1')).toBeNull();
    expect(sandboxRegionError('us east')).toMatch(/region/);
    expect(sandboxTemplateError('ghcr.io/acme/base:1')).toBeNull();
    expect(sandboxTemplateError('-bad')).toMatch(/template/);
  });

  it('the parser drops a bad region/template/provider with the same words', () => {
    const { warnings } = parse(
      'execution.sandbox.region: us east',
      'execution.sandbox.template: -bad',
      'execution.sandbox.provider: Bad_Name',
    );
    expect(warnings).toEqual([
      expect.stringContaining(sandboxProviderNameError('Bad_Name') ?? ''),
      expect.stringContaining(sandboxRegionError('us east') ?? ''),
      expect.stringContaining(sandboxTemplateError('-bad') ?? ''),
    ]);
    expect(SANDBOX_MAX_COST_USD).toBe(1_000_000);
  });
});
