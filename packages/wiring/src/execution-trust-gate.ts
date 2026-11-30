// The plugin execution-backend trust gate (§A5; wired by plan 08 FIX B). Execution backends are
// the HIGHEST-privilege class: they run model-directed, possibly prompt-injected code. A plugin
// backend (`<pluginId>/<name>`, the canonical id `qualifyCanonicalPluginName` gives it,
// packages/plugin-sdk) resolves only when `<pluginId>` is in `execution.trustedExecutionPlugins`.
// Built-ins (no slash: `local`, `docker`, `ssh`) always resolve. An absent or empty list trusts no
// plugin (fail closed). The gate runs at RESOLVE time: a plugin can always register its factory.
//
// Enforced by `guardedExecutionRegistry`, which `buildInfrastructure` (build-infrastructure.ts)
// wraps around the one execution-backend registry every host resolves from
// (`infra.executionBackends`). Pinned by `__tests__/execution-trust-gate.test.ts`.

import { sandboxPluginOf } from '@ethosagent/config';
import type { ExecutionBackendRegistry, Logger } from '@ethosagent/types';
import { pluginTrusted, untrustedPluginReason } from './plugin-trust';

/** Whether a backend may resolve under this trust list. Anything but an array trusts no plugin. */
export function isExecutionBackendAllowed(backendName: string, trustedPlugins?: unknown): boolean {
  return pluginTrusted(backendName, trustedPlugins);
}

/** Why `name` does not resolve when the gate is the reason; `undefined` for a built-in or a listed plugin. */
export function untrustedExecutionBackendReason(
  name: string,
  trustedPlugins: unknown,
): string | undefined {
  const why = untrustedPluginReason(
    'execution backend',
    name,
    trustedPlugins,
    'execution.trustedExecutionPlugins',
  );
  return why === undefined ? undefined : `${why}; add '${sandboxPluginOf(name)}' to allow it`;
}

/**
 * A view of `inner` whose `resolve` and `get` refuse untrusted plugin backends. Registration
 * passes through. `trusted` is read on every call, so a getter sees the current list.
 */
export function guardedExecutionRegistry(
  inner: ExecutionBackendRegistry,
  trusted: () => unknown,
  log: Logger,
): ExecutionBackendRegistry {
  return {
    register: (name, factory) => inner.register(name, factory),
    unregister: (name) => inner.unregister(name),
    resolve: async (name, ctx) => {
      const why = untrustedExecutionBackendReason(name, trusted());
      if (why !== undefined) {
        log.error(why);
        throw new Error(why);
      }
      return inner.resolve(name, ctx);
    },
    get: (name) => (isExecutionBackendAllowed(name, trusted()) ? inner.get(name) : undefined),
    list: () => inner.list(),
  };
}
