// The sandbox provider registry of a host that builds no agent loop (`ethos doctor`, the
// `ethos sandbox` commands): the built-ins plus every installed plugin's providers, loaded by the
// real `PluginLoader` into throwaway registries for everything else (plan 08 Wave 3; the same
// shape as the CLI's boot-time subcommand registry, apps/ethos/src/index.ts). A loop host uses
// its own registry instead (`SandboxRuntime.registry`). Loading never trusts: the gate runs when
// the runtime resolves a provider (`guardedSandboxProviderRegistry`). Plugin execution backends
// land in a throwaway registry too, listed for doctor and never resolved. Pinned by the example
// plugin's `__tests__/unit.test.ts` (examples/plugins/sandbox-provider).

import {
  DefaultExecutionBackendRegistry,
  DefaultHookRegistry,
  DefaultLLMProviderRegistry,
  DefaultMemoryProviderRegistry,
  DefaultPersonalityRegistry,
  DefaultToolRegistry,
} from '@ethosagent/core';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { PluginLoader } from '@ethosagent/plugin-loader';
import type { PluginRegistries } from '@ethosagent/plugin-sdk';
import type { Logger, SandboxProviderRegistry, SecretsResolver, Storage } from '@ethosagent/types';
import { type ComposeSandboxInput, composeSandbox, type SandboxRuntime } from './compose-sandbox';
import { registerBuiltinSandboxProviders } from './sandbox-builtins';

export interface SandboxPluginRegistry {
  registry: SandboxProviderRegistry;
  /** The execution backends the plugins registered (`<pluginId>/<name>`), for doctor's trust rows. */
  executionBackends: () => string[];
  /** Unload the plugins (their own cleanup runs); the registry keeps nothing after it. */
  dispose(): Promise<void>;
}

export async function sandboxRegistryWithPlugins(opts: {
  storage: Storage;
  dataDir: string;
  devProviders: readonly string[];
  secrets?: SecretsResolver;
  logger: Logger;
  /** Directory the workspace plugin sources resolve from (tests). */
  cwd?: string;
}): Promise<SandboxPluginRegistry> {
  const registry = new DefaultSandboxProviderRegistry();
  registerBuiltinSandboxProviders(registry, opts);
  const executionBackends = new DefaultExecutionBackendRegistry();
  const registries: PluginRegistries = {
    tools: new DefaultToolRegistry(),
    hooks: new DefaultHookRegistry(),
    injectors: [],
    injectorPluginIds: new Map(),
    personalities: new DefaultPersonalityRegistry(),
    llmProviders: new DefaultLLMProviderRegistry(),
    memoryProviders: new DefaultMemoryProviderRegistry(),
    sandboxProviders: registry,
    executionBackends,
  };
  const loader = new PluginLoader(registries, {
    storage: opts.storage,
    logger: opts.logger,
    dataDir: opts.dataDir,
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  try {
    await loader.loadAll();
  } catch (err) {
    opts.logger.warn('sandbox: plugins did not load; only built-in providers are listed', {
      error: String(err),
    });
  }
  return {
    registry,
    executionBackends: () => executionBackends.list(),
    dispose: () => loader.unloadAll(),
  };
}

/**
 * `composeSandbox` over `plugins.registry` for a host that builds no loop: its `dispose` closes
 * the runtime, then unloads the plugins (the runtime's providers come from them).
 */
export function composeSandboxWithPlugins(
  plugins: SandboxPluginRegistry,
  input: Omit<ComposeSandboxInput, 'registry'>,
): SandboxRuntime {
  const rt = composeSandbox({ ...input, registry: plugins.registry });
  const close = rt.dispose.bind(rt);
  return Object.assign(rt, {
    dispose: async () => {
      await close();
      await plugins.dispose();
    },
  });
}
