// Plugin sandbox providers in config.yaml (plan 08 Tasks 3.1, 3.4). The parser cannot know a
// plugin's fields (plugins load after config), so `buildSandbox` keeps every
// `execution.sandbox.providers.<pluginId>/<name>.<key>` value raw, and the declared fields
// (`SandboxProviderSettingField`, packages/types) are applied here, where the registration is
// known: in wiring before a factory runs, and in apps/web-api before a write. A key the plugin
// did not declare is an unclaimed notice and never reaches the factory; a `secret` field must be
// its own vault reference and never reaches the factory either. Pinned by
// `__tests__/config-sandbox-plugin.test.ts`.

import type { SandboxProviderSettingField } from '@ethosagent/types';
import { pluginIdError, SANDBOX_SETTING_KEY } from '@ethosagent/types';
import { secretRefFromValue } from '../secrets';
import { splitList } from './utils';

/** Longest value a `string` setting may hold. */
export const SANDBOX_PLUGIN_STRING_MAX = 1000;

/**
 * A trust-list line (`execution.sandbox.trustedPlugins`, `execution.trustedExecutionPlugins`):
 * the canonical plugin ids, deduplicated. Each other entry is a warning naming its canonical form
 * (`pluginIdError`, packages/types); the parser refuses with that hint rather than rewrite the
 * line, and web-contracts refuses with the same words.
 */
export function parseTrustedPluginIds(key: string, raw: string, warnings: string[]): string[] {
  const ids: string[] = [];
  for (const id of splitList(raw)) {
    const why = pluginIdError(id);
    if (why === null) ids.push(id);
    else warnings.push(`${key}: invalid value '${id}' (${why}); ignored.`);
  }
  return [...new Set(ids)];
}

/** `acme` for `acme/cloud`; `undefined` for a built-in name. */
export function sandboxPluginOf(provider: string): string | undefined {
  const slash = provider.indexOf('/');
  return slash > 0 ? provider.slice(0, slash) : undefined;
}

/** Where a plugin provider's `secret` field is vaulted: `execution/<pluginId>/<name>/<key>`. */
export function pluginSandboxSecretRef(provider: string, key: string): string {
  return `execution/${provider}/${key}`;
}

/** Whether `key` is a well-formed setting key (the declared-field grammar, packages/types). */
export function isPluginSettingKey(key: string): boolean {
  return SANDBOX_SETTING_KEY.test(key);
}

/**
 * Why `value` is refused for a declared non-secret field, or `null`. The ONE value check for
 * plugin fields: wiring (factory config) and apps/web-api (`config.update`) both call it.
 */
export function pluginSettingValueError(
  field: SandboxProviderSettingField,
  value: string,
): string | null {
  switch (field.kind) {
    case 'number': {
      const n = Number(value);
      if (value.trim() === '' || !Number.isFinite(n)) return 'must be a number';
      if (field.min !== undefined && n < field.min) return `must be at least ${field.min}`;
      if (field.max !== undefined && n > field.max) return `must be at most ${field.max}`;
      return null;
    }
    case 'boolean':
      return value === 'true' || value === 'false' ? null : 'must be true or false';
    case 'select':
      return (field.options ?? []).includes(value)
        ? null
        : `must be one of ${(field.options ?? []).map((o) => `'${o}'`).join(', ')}`;
    case 'string':
      if (value.length > SANDBOX_PLUGIN_STRING_MAX) {
        return `must be at most ${SANDBOX_PLUGIN_STRING_MAX} characters`;
      }
      // Only a `secret` field holds a reference: a plain field naming one would hand the
      // factory a ref to some other secret, and a Settings clear would drop that entry.
      if (secretRefFromValue(value) !== null || value.includes('secrets:')) {
        return 'must not be a secrets reference (only a secret field holds one)';
      }
      return /[\r\n]/.test(value) ? 'must be one line' : null;
    case 'secret':
      return null;
  }
}

/** What one plugin provider's saved keys amount to once its declared fields are applied. */
export interface PluginSandboxProviderConfig {
  /** `ctx.config` for the factory: valid non-secret declared fields only. */
  config: Record<string, string>;
  /** Declared fields whose saved value was refused, as config.yaml warnings. */
  errors: string[];
  /** Saved keys the plugin did not declare (`execution.sandbox.providers.<name>.<key>`). */
  unclaimed: string[];
}

export function pluginSandboxProviderConfig(
  provider: string,
  fields: readonly SandboxProviderSettingField[] | undefined,
  raw: Readonly<Record<string, string>> | undefined,
): PluginSandboxProviderConfig {
  const out: PluginSandboxProviderConfig = { config: {}, errors: [], unclaimed: [] };
  for (const [key, value] of Object.entries(raw ?? {})) {
    const at = `execution.sandbox.providers.${provider}.${key}`;
    const field = fields?.find((f) => f.key === key);
    if (!field) {
      out.unclaimed.push(at);
      continue;
    }
    if (field.kind === 'secret') {
      if (secretRefFromValue(value) !== pluginSandboxSecretRef(provider, key)) {
        out.errors.push(
          `${at}: must be \${secrets:${pluginSandboxSecretRef(provider, key)}}; ignored.`,
        );
      }
      continue;
    }
    const why = pluginSettingValueError(field, value);
    if (why === null) out.config[key] = value;
    else out.errors.push(`${at}: invalid value '${value}' (${why}); ignored.`);
  }
  return out;
}
