// The one plugin-id rule (plan 08, FIX A). A plugin's raw id (its install directory's name, its
// `ethos.id`, or its npm name without the `@scope/`) is free-form; the id that prefixes its
// `<pluginId>/<name>` sandbox providers and execution backends, and that
// `execution.sandbox.trustedPlugins` and `execution.trustedExecutionPlugins` list, is its
// canonical form. Qualification uses it (`qualifyCanonicalPluginName`, packages/plugin-sdk), the
// sandbox provider registry checks it (`PLUGIN_PROVIDER_NAME_RE`, extensions/execution-sandbox),
// and config and web-contracts refuse anything else with `pluginIdError`. Pinned by
// `__tests__/plugin-id.test.ts`.

/** A canonical plugin id: lowercase letters, digits and `-`, starting with a letter or digit. */
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Longest canonical plugin id. */
export const PLUGIN_ID_MAX = 64;

/**
 * `<canonical plugin id>/<name>` or a bare built-in `<name>`; a name segment is lowercase letters,
 * digits and `-`. The sandbox provider registry and config's provider-name check both use it.
 */
export const PLUGIN_PROVIDER_NAME_RE = /^(?:[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9-]*$/;

/**
 * The canonical form of a raw plugin id: lowercased, every run of characters outside
 * `[a-z0-9-]` (`@`, `/`, `.`, `_`, spaces, ...) becomes one `-`, leading `-` are dropped, and the
 * result is cut at 64. An id already matching `PLUGIN_ID_RE` maps to itself. `''` when nothing
 * is left; a caller registering under it refuses.
 */
export function canonicalPluginId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, PLUGIN_ID_MAX);
}

/** Why `id` is not a canonical plugin id (naming the canonical form when there is one), or `null`. */
export function pluginIdError(id: string): string | null {
  if (PLUGIN_ID_RE.test(id)) return null;
  const canonical = canonicalPluginId(id);
  return canonical === ''
    ? "must be a plugin id like 'acme' (lowercase, digits, '-')"
    : `must be a plugin id like 'acme' (lowercase, digits, '-'); its canonical form is '${canonical}'`;
}
