import type {
  SandboxProviderFactory,
  SandboxProviderOptions,
  SandboxProviderRegistration,
  SandboxProviderRegistry,
} from '@ethosagent/types';

/**
 * The plugin namespacing rule: a bare `name` becomes `<pluginId>/<name>`; a
 * slashed name must start with `<pluginId>/` or this throws. `label` names the
 * kind in the error ("storage backend", "execution backend", "sandbox
 * provider"). Pinned for sandbox providers by
 * `src/__tests__/register-sandbox-provider.test.ts`.
 */
export function qualifyPluginName(pluginId: string, label: string, name: string): string {
  if (name.includes('/') && !name.startsWith(`${pluginId}/`)) {
    throw new Error(
      `Plugin "${pluginId}" cannot register ${label} "${name}": ` +
        `namespaced names must start with the plugin id ("${pluginId}/").`,
    );
  }
  return name.includes('/') ? name : `${pluginId}/${name}`;
}

/**
 * `EthosPluginApi.registerSandboxProvider` (plan 08 Tasks 0.3, 3.4). Registers the
 * factory under its qualified name, with its declared settings, pricing and the
 * plugin's package version (the registry refuses a bad declaration:
 * `DefaultSandboxProviderRegistry.register`), and returns that name so the caller can
 * unregister it on unload. Registration never checks trust: the gate runs when a
 * provider is resolved (`guardedSandboxProviderRegistry`, packages/wiring). Throws when the host wiring exposed no registry: a
 * first-party activation and an isolated plugin host refuse the method before
 * it gets here (`activate-first-party.ts`, `plugin-host/src/child/registries.ts`).
 */
export function registerSandboxProvider(
  at: { pluginId: string; version?: string | undefined },
  registry: SandboxProviderRegistry | undefined,
  [name, factory, opts]: [string, SandboxProviderFactory, SandboxProviderOptions?],
): string {
  const { pluginId } = at;
  if (!registry) {
    throw new Error(
      `Plugin "${pluginId}" called registerSandboxProvider but the host wiring did not expose a SandboxProviderRegistry.`,
    );
  }
  const qualifiedName = qualifyPluginName(pluginId, 'sandbox provider', name);
  const registration: SandboxProviderRegistration = {
    ...opts,
    ...(at.version !== undefined ? { version: at.version } : {}),
  };
  registry.register(qualifiedName, factory, registration);
  return qualifiedName;
}
