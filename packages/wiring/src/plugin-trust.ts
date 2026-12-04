// The one plugin-trust rule both gates use (sandbox providers, sandbox-trust-gate.ts; execution
// backends, execution-trust-gate.ts): a `<pluginId>/<name>` resolves only when `<pluginId>` is in
// the list; a built-in (no slash) always does; anything but an array trusts no plugin (fail
// closed). Pinned by `__tests__/sandbox-trust-gate.test.ts` and `execution-trust-gate.test.ts`.

import { sandboxPluginOf } from '@ethosagent/config';

/** Whether `name` passes a trust list. True for every built-in. */
export function pluginTrusted(name: string, trusted: unknown): boolean {
  const plugin = sandboxPluginOf(name);
  if (plugin === undefined) return true;
  return Array.isArray(trusted) && trusted.includes(plugin);
}

/** `<kind> '<name>' comes from plugin '<id>', which is not in <listKey>`, or `undefined` when trusted. */
export function untrustedPluginReason(
  kind: 'sandbox provider' | 'execution backend',
  name: string,
  trusted: unknown,
  listKey: string,
): string | undefined {
  if (pluginTrusted(name, trusted)) return undefined;
  return `${kind} '${name}' comes from plugin '${sandboxPluginOf(name)}', which is not in ${listKey}`;
}
