// Plan 08-sandbox-providers Task 4.2 — `execution.sandbox.proxy.<NAME>.{enabled,hosts,header,
// prefix}`: parse, defaults, grammar, fail-closed invalid entries, and the writeConfig round trip.

import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  ethosDir,
  parseConfigYaml,
  readRawConfig,
  resolveSandbox,
  sandboxProxyHeaderError,
  sandboxProxyHostError,
  sandboxProxyPrefixError,
  writeConfig,
} from '../index';

const ref = (path: string) => ['${', 'secrets:', path, '}'].join('');
const base = ['provider: ollama', 'model: llama3.2', 'apiKey: sk', 'personality: p'];
const BIND = `execution.sandbox.env.GITHUB_TOKEN: ${ref('execution/sandbox/env/GITHUB_TOKEN')}`;
const parse = (...lines: string[]) => {
  const cfg = parseConfigYaml([...base, ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg), r: resolveSandbox(cfg.executionSandbox) };
};

describe('execution.sandbox.proxy.*', () => {
  it('parses an entry and applies the defaults (Authorization, Bearer )', () => {
    const { r, warnings, errors } = parse(
      BIND,
      'execution.sandbox.proxy.GITHUB_TOKEN.enabled: true',
      'execution.sandbox.proxy.GITHUB_TOKEN.hosts: api.github.com, Uploads.GitHub.com',
    );
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(r.proxy.GITHUB_TOKEN).toEqual({
      enabled: true,
      hosts: ['api.github.com', 'uploads.github.com'],
      header: 'Authorization',
      prefix: 'Bearer ',
    });
  });

  it('a non-Authorization header defaults to no prefix; an explicit empty prefix reads back', () => {
    const api = parse(
      BIND,
      'execution.sandbox.proxy.GITHUB_TOKEN.header: x-api-key',
      'execution.sandbox.proxy.GITHUB_TOKEN.hosts: api.example.com',
    ).r.proxy.GITHUB_TOKEN;
    expect(api?.prefix).toBe('');
    expect(
      parse(BIND, 'execution.sandbox.proxy.GITHUB_TOKEN.prefix: ""').r.proxy.GITHUB_TOKEN?.prefix,
    ).toBe('');
    expect(
      parse(BIND, 'execution.sandbox.proxy.GITHUB_TOKEN.prefix:').r.proxy.GITHUB_TOKEN?.prefix,
    ).toBe('');
    expect(
      parse(BIND, 'execution.sandbox.proxy.GITHUB_TOKEN.prefix: "token "').r.proxy.GITHUB_TOKEN
        ?.prefix,
    ).toBe('token ');
  });

  it('an entry without its env binding is ignored with a warning', () => {
    const { r, warnings } = parse('execution.sandbox.proxy.NPM_TOKEN.enabled: true');
    expect(r.proxy).toEqual({});
    expect(warnings).toEqual([
      expect.stringContaining('no execution.sandbox.env.NPM_TOKEN binding'),
    ]);
  });

  it('fails closed: a bad value keeps the entry and refuses it, never drops it back to env', () => {
    const { r, warnings } = parse(
      BIND,
      'execution.sandbox.proxy.GITHUB_TOKEN.enabled: true',
      'execution.sandbox.proxy.GITHUB_TOKEN.hosts: *',
    );
    expect(warnings).toEqual([expect.stringContaining('wildcards are refused')]);
    expect(r.proxy.GITHUB_TOKEN?.enabled).toBe(true);
    expect(r.proxy.GITHUB_TOKEN?.error).toContain('execution.sandbox.proxy.GITHUB_TOKEN.hosts');
    const noHosts = parse(BIND, 'execution.sandbox.proxy.GITHUB_TOKEN.enabled: true').r;
    expect(noHosts.proxy.GITHUB_TOKEN?.error).toContain('at least one host');
    const badEnabled = parse(BIND, 'execution.sandbox.proxy.GITHUB_TOKEN.enabled: yes').r;
    expect(badEnabled.proxy.GITHUB_TOKEN?.error).toContain('expected true or false');
  });

  it('host, header and prefix grammar', () => {
    expect(sandboxProxyHostError('api.github.com')).toBeNull();
    expect(sandboxProxyHostError('*')).toMatch(/wildcards are refused/);
    expect(sandboxProxyHostError('*.github.com')).toMatch(/wildcards are refused/);
    expect(sandboxProxyHostError('localhost')).toMatch(/exact hostname/);
    expect(sandboxProxyHostError('API.github.com')).toMatch(/exact hostname/);
    expect(sandboxProxyHeaderError('Authorization')).toBeNull();
    expect(sandboxProxyHeaderError('x-api-key')).toBeNull();
    for (const h of ['Host', 'content-length', 'Cookie', 'Transfer-Encoding', 'connection']) {
      expect(sandboxProxyHeaderError(h)).toMatch(/cannot be proxied/);
    }
    expect(sandboxProxyHeaderError('bad header')).toMatch(/HTTP header name/);
    expect(sandboxProxyPrefixError('')).toBeNull();
    expect(sandboxProxyPrefixError('Bearer ')).toBeNull();
    expect(sandboxProxyPrefixError('a\r\nb')).toMatch(/line break/);
    expect(sandboxProxyPrefixError('x'.repeat(65))).toMatch(/at most 64/);
  });

  it('round-trips through writeConfig, keeping a trailing space and an empty prefix', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(ethosDir());
    const env = {
      GITHUB_TOKEN: ref('execution/sandbox/env/GITHUB_TOKEN'),
      NPM_TOKEN: ref('execution/sandbox/env/NPM_TOKEN'),
    };
    await writeConfig(
      storage,
      {
        provider: 'ollama',
        model: 'llama3.2',
        apiKey: 'sk',
        personality: 'p',
        executionSandbox: {
          env,
          proxy: {
            GITHUB_TOKEN: { enabled: true, hosts: ['api.github.com'], prefix: 'Bearer ' },
            NPM_TOKEN: {
              enabled: false,
              hosts: ['registry.npmjs.org'],
              header: 'Authorization',
              prefix: '',
            },
          },
        },
      },
      new InMemorySecretsResolver(),
    );
    const raw = (await storage.read(join(ethosDir(), 'config.yaml'))) ?? '';
    expect(raw).toContain('execution.sandbox.proxy.GITHUB_TOKEN.enabled: true');
    expect(raw).toContain('execution.sandbox.proxy.GITHUB_TOKEN.hosts: api.github.com');
    expect(raw).toContain('execution.sandbox.proxy.GITHUB_TOKEN.prefix: "Bearer "');
    expect(raw).toContain('execution.sandbox.proxy.NPM_TOKEN.prefix: ""');
    const back = resolveSandbox((await readRawConfig(storage))?.executionSandbox).proxy;
    expect(back.GITHUB_TOKEN).toEqual({
      enabled: true,
      hosts: ['api.github.com'],
      header: 'Authorization',
      prefix: 'Bearer ',
    });
    expect(back.NPM_TOKEN?.prefix).toBe('');
    expect(back.NPM_TOKEN?.enabled).toBe(false);
  });
});
