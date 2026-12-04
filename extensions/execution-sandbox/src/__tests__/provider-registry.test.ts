import type { SandboxProviderFactory } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { DefaultSandboxProviderRegistry } from '../provider-registry';
import { createFakeSandboxProvider } from '../testing';

const factory: SandboxProviderFactory = () => createFakeSandboxProvider({ mode: 'memory' });

describe('DefaultSandboxProviderRegistry', () => {
  it('registers, lists, gets and unregisters', () => {
    const r = new DefaultSandboxProviderRegistry();
    r.register('fake', factory);
    r.register('acme/cloud', factory);
    expect(r.list()).toEqual(['acme/cloud', 'fake']);
    expect(r.get('fake')).toBe(factory);
    r.unregister('fake');
    expect(r.get('fake')).toBeUndefined();
    r.unregister('fake');
  });

  it('refuses a second registration under the same name', () => {
    const r = new DefaultSandboxProviderRegistry();
    r.register('fake', factory);
    expect(() => r.register('fake', factory)).toThrow(/already registered/);
  });

  it('refuses an empty or malformed name', () => {
    const r = new DefaultSandboxProviderRegistry();
    expect(() => r.register('', factory)).toThrow(/name/);
    expect(() => r.register('a/b/c', factory)).toThrow(/name/);
  });

  it('accepts only names config can select: canonical plugin id, lowercase name (FIX A)', () => {
    const r = new DefaultSandboxProviderRegistry();
    for (const bad of ['acme.io/cloud', 'Acme/cloud', 'acme_co/cloud', 'acme/Cloud', 'e2b.v2']) {
      expect(() => r.register(bad, factory)).toThrow(/must be <name> or <pluginId>\/<name>/);
    }
    r.register('acme-io-co/cloud', factory);
    expect(r.list()).toEqual(['acme-io-co/cloud']);
  });

  it('keeps registration options and refuses a bad declaration (plan 08 Tasks 3.4, 3.6)', () => {
    const r = new DefaultSandboxProviderRegistry();
    const settings = [{ key: 'endpoint', label: 'Endpoint', kind: 'string' as const }];
    r.register('acme/cloud', factory, { settings, version: '1.2.3' });
    expect(r.describe('acme/cloud')).toEqual({ settings, version: '1.2.3' });
    expect(r.describe('fake')).toBeUndefined();
    expect(() =>
      r.register('acme/bad', factory, {
        pricing: { vcpuSecondUsd: -1, gibSecondUsd: 0, source: 'x', asOf: '2026-11-29' },
      }),
    ).toThrow(/acme\/bad.*vcpuSecondUsd/);
    expect(r.get('acme/bad')).toBeUndefined();
    r.unregister('acme/cloud');
    expect(r.describe('acme/cloud')).toBeUndefined();
  });
});
