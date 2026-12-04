// Plan 08 Wave 3: `execution.sandbox.trustedPlugins`, `execution.sandbox.probe`, and a plugin
// provider's own keys `execution.sandbox.providers.<pluginId>/<name>.<key>`, kept raw by the
// parser and checked against the plugin's declared fields by `pluginSandboxProviderConfig`.

import type { SandboxProviderSettingField } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  isSandboxConfigKey,
  parseConfigYaml,
  pluginSandboxProviderConfig,
  pluginSandboxSecretRef,
  resolveSandbox,
  sandboxProviderFactoryConfig,
  secretRefForConfigKey,
} from '../index';

const ref = (path: string) => ['${', 'secrets:', path, '}'].join('');
const parse = (...lines: string[]) => {
  const cfg = parseConfigYaml(['provider: ollama', 'model: m', ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
};
const FIELDS: SandboxProviderSettingField[] = [
  { key: 'endpoint', label: 'Endpoint', kind: 'string' },
  { key: 'size', label: 'Size', kind: 'number', min: 1, max: 8 },
  { key: 'fast', label: 'Fast', kind: 'boolean' },
  { key: 'tier', label: 'Tier', kind: 'select', options: ['small', 'large'] },
  { key: 'token', label: 'Token', kind: 'secret' },
];

describe('execution.sandbox.trustedPlugins and probe', () => {
  it('fails closed: unset trusts no plugin and probes no first-party provider', () => {
    expect(resolveSandbox(undefined)).toMatchObject({ trustedPlugins: [], probe: false });
  });

  it('parses a list of plugin ids and the probe switch', () => {
    const { cfg, warnings } = parse(
      'execution.sandbox.trustedPlugins: sandbox-example, acme, acme',
      'execution.sandbox.probe: true',
    );
    expect(warnings).toEqual([]);
    expect(resolveSandbox(cfg.executionSandbox)).toMatchObject({
      trustedPlugins: ['sandbox-example', 'acme'],
      probe: true,
    });
  });

  it('drops a malformed id and a non-boolean probe with a warning naming the key', () => {
    const { cfg, warnings } = parse(
      'execution.sandbox.trustedPlugins: Acme/Cloud, ok',
      'execution.sandbox.probe: maybe',
    );
    expect(resolveSandbox(cfg.executionSandbox)).toMatchObject({
      trustedPlugins: ['ok'],
      probe: false,
    });
    expect(warnings.join('\n')).toMatch(
      /execution\.sandbox\.trustedPlugins: invalid value 'Acme\/Cloud'/,
    );
    expect(warnings.join('\n')).toMatch(/execution\.sandbox\.probe: invalid value 'maybe'/);
  });
});

describe('execution.sandbox.providers.<pluginId>/<name>.<key>', () => {
  it('the parser claims plugin keys and keeps them raw', () => {
    const { cfg } = parse(
      'execution.sandbox.providers.acme/cloud.endpoint: http://127.0.0.1:9',
      'execution.sandbox.providers.acme/cloud.mystery: 1',
    );
    expect(isSandboxConfigKey('execution.sandbox.providers.acme/cloud.mystery')).toBe(true);
    expect(isSandboxConfigKey('execution.sandbox.providers.acme/cloud.bad-key')).toBe(false);
    expect(resolveSandbox(cfg.executionSandbox).providers['acme/cloud']).toEqual({
      endpoint: 'http://127.0.0.1:9',
      mystery: '1',
    });
  });

  it('applies the declared fields: valid values pass, secrets and undeclared keys never do', () => {
    const r = pluginSandboxProviderConfig('acme/cloud', FIELDS, {
      endpoint: 'http://127.0.0.1:9',
      size: '4',
      fast: 'true',
      tier: 'large',
      token: ref('execution/acme/cloud/token'),
      mystery: 'x',
    });
    expect(r.config).toEqual({
      endpoint: 'http://127.0.0.1:9',
      size: '4',
      fast: 'true',
      tier: 'large',
    });
    expect(r.errors).toEqual([]);
    expect(r.unclaimed).toEqual(['execution.sandbox.providers.acme/cloud.mystery']);
  });

  it('refuses out-of-bounds, unknown options and a secret that is not its own reference', () => {
    const r = pluginSandboxProviderConfig('acme/cloud', FIELDS, {
      size: '9',
      fast: 'yes',
      tier: 'huge',
      token: 'plain-text-token',
    });
    expect(r.config).toEqual({});
    expect(r.errors).toEqual([
      "execution.sandbox.providers.acme/cloud.size: invalid value '9' (must be at most 8); ignored.",
      "execution.sandbox.providers.acme/cloud.fast: invalid value 'yes' (must be true or false); ignored.",
      "execution.sandbox.providers.acme/cloud.tier: invalid value 'huge' (must be one of 'small', 'large'); ignored.",
      `execution.sandbox.providers.acme/cloud.token: must be ${ref('execution/acme/cloud/token')}; ignored.`,
    ]);
    expect(
      pluginSandboxProviderConfig('acme/cloud', FIELDS, { token: ref('execution/e2b/api_key') })
        .errors,
    ).toHaveLength(1);
  });

  it('the factory gets only declared, valid, non-secret values; none declared means nothing', () => {
    const { cfg } = parse(
      'execution.sandbox.providers.acme/cloud.endpoint: http://x',
      `execution.sandbox.providers.acme/cloud.token: ${ref('execution/acme/cloud/token')}`,
    );
    const r = resolveSandbox(cfg.executionSandbox);
    expect(sandboxProviderFactoryConfig(r, 'acme/cloud', FIELDS)).toEqual({ endpoint: 'http://x' });
    expect(sandboxProviderFactoryConfig(r, 'acme/cloud')).toEqual({});
  });

  it('a plugin secret is vaulted at execution/<pluginId>/<name>/<key>, never by the ref minter', () => {
    expect(pluginSandboxSecretRef('acme/cloud', 'token')).toBe('execution/acme/cloud/token');
    expect(secretRefForConfigKey('execution.sandbox.providers.acme/cloud.token')).toBeNull();
    expect(secretRefForConfigKey('execution.sandbox.providers.acme/cloud.apiKey')).toBeNull();
    expect(secretRefForConfigKey('execution.sandbox.providers.e2b.apiKey')).toBe(
      'execution/e2b/api_key',
    );
  });
});
