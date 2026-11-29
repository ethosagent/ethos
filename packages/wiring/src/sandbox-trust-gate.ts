// The plugin sandbox provider trust gate (plan 08 S14). Plugin providers are default-deny: a
// provider named `<pluginId>/<name>` resolves only when `<pluginId>` is in
// `execution.sandbox.trustedPlugins`. Built-ins (no slash) always resolve. The gate runs at
// RESOLVE time: registration always succeeds (the plugin loader never sees it), and every read
// that would build or run a provider goes through `get`, which answers `undefined` for an
// untrusted plugin. An absent or empty list trusts nothing (fail closed, `resolveSandbox`).
//
// Enforced by `guardedSandboxProviderRegistry`, used by `composeSandbox` (compose-sandbox.ts) for
// every provider build, prime, probe and manager, and by the posture's `trusted` check
// (`sandboxRefused.reason: 'untrusted-plugin'`, resolve-execution-posture.ts). Pinned by
// `__tests__/sandbox-trust-gate.test.ts`.

import { sandboxPluginOf } from '@ethosagent/config';
import type {
  SandboxProviderFactory,
  SandboxProviderRegistration,
  SandboxProviderRegistry,
} from '@ethosagent/types';

/** Whether a provider may resolve under this trust list. Anything but an array trusts no plugin. */
export function sandboxProviderTrusted(name: string, trusted: unknown): boolean {
  const plugin = sandboxPluginOf(name);
  if (plugin === undefined) return true;
  return Array.isArray(trusted) && trusted.includes(plugin);
}

/**
 * Why `name` does not resolve, when the gate is the reason; `undefined` otherwise (a built-in, or
 * a listed plugin). The one wording for the build refusal and the posture's `untrusted-plugin`.
 */
export function untrustedReason(name: string, trusted: unknown): string | undefined {
  if (sandboxProviderTrusted(name, trusted)) return undefined;
  return `sandbox provider '${name}' comes from plugin '${sandboxPluginOf(name)}', which is not in execution.sandbox.trustedPlugins`;
}

export interface GuardedSandboxProviderRegistry extends SandboxProviderRegistry {
  /** Whether `name` passes the gate (true for every built-in). */
  trusted(name: string): boolean;
  /** Whether a factory is registered under `name`, trusted or not. */
  registered(name: string): boolean;
}

/**
 * A view of `inner` whose `get` refuses untrusted plugin providers. `trusted` is read on every
 * call, so a policy getter sees the current list.
 */
export function guardedSandboxProviderRegistry(
  inner: SandboxProviderRegistry,
  trusted: () => unknown,
): GuardedSandboxProviderRegistry {
  return {
    register: (name: string, f: SandboxProviderFactory, r?: SandboxProviderRegistration) =>
      inner.register(name, f, r),
    unregister: (name) => inner.unregister(name),
    get: (name) => (sandboxProviderTrusted(name, trusted()) ? inner.get(name) : undefined),
    list: () => inner.list(),
    describe: (name) => inner.describe?.(name),
    trusted: (name) => sandboxProviderTrusted(name, trusted()),
    registered: (name) => inner.get(name) !== undefined,
  };
}
