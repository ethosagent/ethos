// `EthosPluginApi.registerSandboxProvider` (plan 08 Task 0.3): same namespacing
// rule as `registerExecutionBackend` — a bare name is qualified to
// `<pluginId>/<name>`, a slashed name must start with the plugin's own id.

import {
  DefaultExecutionBackendRegistry,
  DefaultHookRegistry,
  DefaultLLMProviderRegistry,
  DefaultMemoryProviderRegistry,
  DefaultPersonalityRegistry,
  DefaultToolRegistry,
} from '@ethosagent/core';
import type {
  ContextInjector,
  SandboxProvider,
  SandboxProviderFactory,
  SandboxProviderRegistration,
  SandboxProviderRegistry,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { PluginApiImpl, type PluginRegistries } from '../index';

class MapSandboxProviderRegistry implements SandboxProviderRegistry {
  private readonly factories = new Map<string, SandboxProviderFactory>();
  readonly registrations = new Map<string, SandboxProviderRegistration | undefined>();
  register(name: string, factory: SandboxProviderFactory, r?: SandboxProviderRegistration): void {
    this.factories.set(name, factory);
    this.registrations.set(name, r);
  }
  unregister(name: string): void {
    this.factories.delete(name);
  }
  get(name: string): SandboxProviderFactory | undefined {
    return this.factories.get(name);
  }
  list(): string[] {
    return [...this.factories.keys()];
  }
}

function registries(sandboxProviders?: SandboxProviderRegistry): PluginRegistries {
  return {
    tools: new DefaultToolRegistry(),
    hooks: new DefaultHookRegistry(),
    injectors: [],
    injectorPluginIds: new Map<ContextInjector, string>(),
    personalities: new DefaultPersonalityRegistry(),
    llmProviders: new DefaultLLMProviderRegistry(),
    memoryProviders: new DefaultMemoryProviderRegistry(),
    ...(sandboxProviders ? { sandboxProviders } : {}),
  };
}

const factory: SandboxProviderFactory = () => ({}) as SandboxProvider;

describe('registerSandboxProvider', () => {
  it('qualifies a bare name with the plugin id', () => {
    const reg = new MapSandboxProviderRegistry();
    new PluginApiImpl('acme', registries(reg)).registerSandboxProvider('cloud', factory);
    expect(reg.list()).toEqual(['acme/cloud']);
    expect(reg.get('acme/cloud')).toBe(factory);
  });

  it('accepts a slashed name that starts with the plugin id', () => {
    const reg = new MapSandboxProviderRegistry();
    new PluginApiImpl('acme', registries(reg)).registerSandboxProvider('acme/cloud', factory);
    expect(reg.list()).toEqual(['acme/cloud']);
  });

  it("refuses a slashed name under another plugin's id", () => {
    const reg = new MapSandboxProviderRegistry();
    const api = new PluginApiImpl('acme', registries(reg));
    expect(() => api.registerSandboxProvider('other/cloud', factory)).toThrow(
      'Plugin "acme" cannot register sandbox provider "other/cloud": namespaced names must start with the plugin id ("acme/").',
    );
    expect(reg.list()).toEqual([]);
  });

  it('throws when the host wiring exposes no registry', () => {
    const api = new PluginApiImpl('acme', registries());
    expect(() => api.registerSandboxProvider('cloud', factory)).toThrow(
      'Plugin "acme" called registerSandboxProvider but the host wiring did not expose a SandboxProviderRegistry.',
    );
  });

  it('unload unregisters what the plugin registered, and only that', () => {
    const reg = new MapSandboxProviderRegistry();
    reg.register('e2b', factory);
    const api = new PluginApiImpl('acme', registries(reg));
    api.registerSandboxProvider('cloud', factory);
    api.cleanup();
    expect(reg.list()).toEqual(['e2b']);
  });

  it('passes declared settings, pricing and the plugin version to the registry (Tasks 3.4, 3.6)', () => {
    const reg = new MapSandboxProviderRegistry();
    const settings = [{ key: 'endpoint', label: 'Endpoint', kind: 'string' as const }];
    const pricing = { vcpuSecondUsd: 0, gibSecondUsd: 0, source: 'test', asOf: '2026-11-29' };
    const api = new PluginApiImpl('acme', registries(reg), undefined, '1.4.0');
    api.registerSandboxProvider('cloud', factory, { settings, pricing });
    expect(reg.registrations.get('acme/cloud')).toEqual({ settings, pricing, version: '1.4.0' });
    new PluginApiImpl('beta', registries(reg)).registerSandboxProvider('cloud', factory);
    expect(reg.registrations.get('beta/cloud')).toEqual({});
  });
});

// FIX A: the prefix is the canonical plugin id (`canonicalPluginId`, packages/types), for sandbox
// providers and execution backends alike, so it is what the trust lists name.
describe('canonical plugin id prefix', () => {
  it('registers a raw id under its canonical form, bare or slashed', () => {
    const reg = new MapSandboxProviderRegistry();
    const api = new PluginApiImpl('Acme.IO_co', registries(reg));
    api.registerSandboxProvider('cloud', factory);
    api.registerSandboxProvider('Acme.IO_co/edge', factory);
    api.registerSandboxProvider('acme-io-co/gpu', factory);
    expect(reg.list()).toEqual(['acme-io-co/cloud', 'acme-io-co/edge', 'acme-io-co/gpu']);
    api.cleanup();
    expect(reg.list()).toEqual([]);
  });

  it("refuses another plugin's prefix, naming the canonical one", () => {
    const api = new PluginApiImpl('Acme.IO_co', registries(new MapSandboxProviderRegistry()));
    expect(() => api.registerSandboxProvider('other/cloud', factory)).toThrow(
      'namespaced names must start with the plugin id ("acme-io-co/")',
    );
  });

  it('refuses a plugin whose id has no canonical form', () => {
    const reg = new MapSandboxProviderRegistry();
    const api = new PluginApiImpl('___', registries(reg));
    expect(() => api.registerSandboxProvider('cloud', factory)).toThrow(/has no canonical form/);
    expect(reg.list()).toEqual([]);
  });

  it('applies the same rule to execution backends', () => {
    const executionBackends = new DefaultExecutionBackendRegistry();
    const api = new PluginApiImpl('Acme.IO_co', { ...registries(), executionBackends });
    api.registerExecutionBackend('process', () => ({}) as never);
    expect(executionBackends.list()).toContain('acme-io-co/process');
    expect(() =>
      new PluginApiImpl('@/', { ...registries(), executionBackends }).registerExecutionBackend(
        'x',
        () => ({}) as never,
      ),
    ).toThrow(/has no canonical form/);
  });
});
