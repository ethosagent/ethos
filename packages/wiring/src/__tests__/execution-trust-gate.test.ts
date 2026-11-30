// The plugin execution-backend trust gate (plan 08 FIX B): `execution.trustedExecutionPlugins`
// decides which `<pluginId>/<name>` backends resolve; built-ins always do; absent or empty trusts
// no plugin. `buildInfrastructure` wraps the one registry hosts resolve from.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultExecutionBackendRegistry } from '@ethosagent/core';
import { noopLogger } from '@ethosagent/logger';
import type { ExecutionBackend, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  guardedExecutionRegistry,
  isExecutionBackendAllowed,
  untrustedExecutionBackendReason,
} from '../execution-trust-gate';

describe('isExecutionBackendAllowed', () => {
  it('always allows built-in backends (no namespace)', () => {
    expect(isExecutionBackendAllowed('local')).toBe(true);
    expect(isExecutionBackendAllowed('docker')).toBe(true);
    expect(isExecutionBackendAllowed('ssh')).toBe(true);
  });

  it('denies plugin backends when no allowlist, an empty one, or a non-array is configured', () => {
    expect(isExecutionBackendAllowed('my-plugin/process')).toBe(false);
    expect(isExecutionBackendAllowed('my-plugin/process', [])).toBe(false);
    expect(isExecutionBackendAllowed('my-plugin/process', 'my-plugin')).toBe(false);
  });

  it('matches by the plugin id prefix (before /)', () => {
    expect(isExecutionBackendAllowed('acme/docker-alt', ['acme'])).toBe(true);
    expect(isExecutionBackendAllowed('acme/docker-alt', ['acme-other'])).toBe(false);
  });
});

const secrets: SecretsResolver = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
const ctx = { config: {}, secrets, logger: noopLogger };
const backend = { kind: 'plugin' } as unknown as ExecutionBackend;

function registry(trusted: () => unknown) {
  const inner = new DefaultExecutionBackendRegistry();
  const guarded = guardedExecutionRegistry(inner, trusted, noopLogger);
  guarded.register('local', () => ({ kind: 'local' }) as unknown as ExecutionBackend);
  guarded.register('acme-io-co/process', () => backend);
  return guarded;
}

describe('guardedExecutionRegistry', () => {
  it('refuses an untrusted plugin backend with a named reason, and lists it registered', async () => {
    const r = registry(() => undefined);
    expect(r.list()).toContain('acme-io-co/process');
    await expect(r.resolve('acme-io-co/process', ctx)).rejects.toThrow(
      "execution backend 'acme-io-co/process' comes from plugin 'acme-io-co', which is not in execution.trustedExecutionPlugins; add 'acme-io-co' to allow it",
    );
    expect(r.get('acme-io-co/process')).toBeUndefined();
  });

  it('resolves a trusted plugin backend, reading the list on every call', async () => {
    let trusted: string[] = [];
    const r = registry(() => trusted);
    await expect(r.resolve('acme-io-co/process', ctx)).rejects.toThrow(/not in execution/);
    trusted = ['acme-io-co'];
    expect(await r.resolve('acme-io-co/process', ctx)).toBe(backend);
    expect(r.get('acme-io-co/process')).toBe(backend);
  });

  it('leaves built-ins unaffected', async () => {
    const r = registry(() => []);
    expect(await r.resolve('local', ctx)).toMatchObject({ kind: 'local' });
    expect(untrustedExecutionBackendReason('docker', undefined)).toBeUndefined();
  });

  it('is what buildInfrastructure exposes as infra.executionBackends', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'build-infrastructure.ts'), 'utf8');
    expect(src).toMatch(
      /const executionBackends = guardedExecutionRegistry\(\s*new DefaultExecutionBackendRegistry\(\),\s*\(\) => config\.execution\?\.trustedExecutionPlugins,/,
    );
  });
});
