import {
  buildSandbox,
  isSandboxConfigKey,
  isSandboxProviderSecret,
  pluginSandboxSecretRef,
  pluginSettingValueError,
  resolveSandbox,
  SANDBOX_PROVIDER_FIELDS,
  sandboxPluginOf,
  sandboxSecretRefError,
} from '@ethosagent/config';
import { settingToWire } from '../sandbox-providers.service';
import type { ConfigGetResult } from './get-result';
import { readTrustList, setTrustList } from './trust-list';
import type { ConfigServiceOptions, ConfigUpdateInput } from './update-input';
import { invalidValue } from './validate';

// `execution.remote` and `execution.sandbox.*` read and write sides of ConfigService
// (plan 08-sandbox-providers Task 0.10), kept out of `config.service.ts` for the source-size gate.

const PREFIX = 'execution.';

/**
 * What `config.get` reports for the sandbox keys. The values come from the SAME parser the
 * gateway boots with (`buildSandbox` over the keys it claims), so a hand-edited out-of-range
 * number reads back clamped, exactly as the runtime will use it, and a key the parser would
 * refuse never shows. Keys with a default are resolved; the rest are null when unset.
 * `envPreviews` holds a redacted preview per variable: the vault value is never returned.
 */
export async function readExecutionSandbox(
  p: Record<string, string>,
  keyPreview: (value: string | undefined) => Promise<string | null>,
  deps: Pick<ConfigServiceOptions, 'sandboxProviders'> = {},
): Promise<ConfigGetResult['executionSandbox']> {
  const kv: Record<string, string> = {};
  for (const [key, value] of Object.entries(p)) {
    if (isSandboxConfigKey(key)) kv[key.slice(PREFIX.length)] = value;
  }
  const { sandbox } = buildSandbox(kv);
  const r = resolveSandbox(sandbox);
  const envPreviews: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(r.env)) envPreviews[name] = await keyPreview(value);
  // Every provider and field in `SANDBOX_PROVIDER_FIELDS`, so the pane always has its block.
  const providers: Record<string, Record<string, string | null>> = {};
  const providerPreviews: Record<string, Record<string, string | null>> = {};
  for (const [name, fields] of Object.entries(SANDBOX_PROVIDER_FIELDS)) {
    const saved = r.providers[name] ?? {};
    const plain: Record<string, string | null> = {};
    const previews: Record<string, string | null> = {};
    for (const [field, spec] of Object.entries(fields)) {
      const value = saved[field];
      if (spec.secret) previews[field] = value === undefined ? null : await keyPreview(value);
      else plain[field] = value ?? null;
    }
    providers[name] = plain;
    providerPreviews[name] = previews;
  }
  // Plugin providers (plan 08 Task 3.4): one block per provider the serving loop registered,
  // driven by what it declares (`providerSettings`). A secret field only as a preview; a saved
  // key it does not declare is not a field (the catalog names it as unclaimed).
  const providerSettings: ConfigGetResult['executionSandbox']['providerSettings'] = {};
  const registry = deps.sandboxProviders?.();
  for (const name of registry?.list() ?? []) {
    if (sandboxPluginOf(name) === undefined) continue;
    const declared = registry?.describe?.(name)?.settings ?? [];
    providerSettings[name] = declared.map(settingToWire);
    const saved = r.providers[name] ?? {};
    providers[name] = {};
    providerPreviews[name] = {};
    for (const f of declared) {
      const value = saved[f.key];
      if (f.kind === 'secret') {
        providerPreviews[name][f.key] = value === undefined ? null : await keyPreview(value);
      } else providers[name][f.key] = value ?? null;
    }
  }
  return {
    remote: r.remote,
    provider: r.provider ?? null,
    for: r.for,
    idleMinutes: r.idleMinutes,
    backstopExtraMinutes: r.backstopExtraMinutes,
    retainHours: r.retainHours,
    snapshotTtlHours: sandbox?.snapshotTtlHours ?? null,
    maxCostUsd: r.maxCostUsd ?? null,
    egressAllow: r.egressAllow ?? [],
    region: r.region ?? null,
    template: r.template ?? null,
    cpu: r.cpu,
    memoryMb: r.memoryMb,
    envPreviews,
    providers,
    providerPreviews,
    workloads: r.workloads,
    providerSettings,
    trustedPlugins: readTrustList(p, 'execution.sandbox.trustedPlugins'),
    probe: r.probe,
    activity: { bufferLines: r.activityBufferLines },
    seed: {
      url: r.seed?.url ?? null,
      ref: r.seed?.ref ?? 'main',
      depth: r.seed?.depth ?? 1,
      tokenSecretPreview:
        sandbox?.seed?.git?.tokenSecret === undefined
          ? null
          : await keyPreview(sandbox.seed.git.tokenSecret),
      reuseSnapshot: r.seed?.reuseSnapshot ?? sandbox?.seed?.reuseSnapshot ?? true,
    },
  };
}

/**
 * Per-field merge of an `executionSandbox` patch into the passthrough writes (null clears one
 * key). `egressAllow` replaces the whole list. An `env` value is write-only: non-empty is
 * written (and vaulted by `ConfigRepository` under `execution/sandbox/env/<NAME>`), an empty
 * string keeps the stored reference, null removes the variable; a provider credential
 * (a `secret` field of `SANDBOX_PROVIDER_FIELDS`) and the seed token (`seed.tokenSecret`) are written the same way;
 * `workloads` replaces the whole list. Bounds and shapes were checked
 * by `validateExecutionSandbox` before this runs.
 */
export async function setExecutionSandbox(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  setList: (key: string, v: string[] | null | undefined, sep?: string) => void,
  deleteKeys: string[],
  s: NonNullable<ConfigUpdateInput['executionSandbox']>,
  deps: Pick<ConfigServiceOptions, 'secrets' | 'sandboxProviders'> = {},
): Promise<void> {
  setTrustList(setList, 'execution.sandbox.trustedPlugins', s.trustedPlugins);
  set('execution.sandbox.probe', s.probe);
  set('execution.remote', s.remote);
  set('execution.sandbox.provider', s.provider);
  for (const [id, provider] of Object.entries(s.for ?? {})) {
    set(`execution.sandbox.for.${id}`, provider);
  }
  set('execution.sandbox.idleMinutes', s.idleMinutes);
  set('execution.sandbox.backstopExtraMinutes', s.backstopExtraMinutes);
  set('execution.sandbox.retainHours', s.retainHours);
  set('execution.sandbox.snapshotTtlHours', s.snapshotTtlHours);
  set('execution.sandbox.maxCostUsd', s.maxCostUsd);
  setList('execution.sandbox.egress.allow', s.egressAllow);
  set('execution.sandbox.region', s.region);
  set('execution.sandbox.template', s.template);
  set('execution.sandbox.cpu', s.cpu);
  set('execution.sandbox.memoryMb', s.memoryMb);
  set('execution.sandbox.activity.bufferLines', s.activity?.bufferLines);
  for (const [name, value] of Object.entries(s.env ?? {})) {
    const key = `execution.sandbox.env.${name}`;
    if (value === null) deleteKeys.push(key);
    else if (value !== '') set(key, value);
  }
  // Provider blocks: a credential is write-only like an env value (vaulted by ConfigRepository
  // at `execution/<provider>/<snake_field>`); the other fields are plain per-field merges.
  for (const [name, fields] of Object.entries(s.providers ?? {})) {
    if (sandboxPluginOf(name) !== undefined) {
      await setPluginProvider(set, deleteKeys, name, fields ?? {}, deps);
      continue;
    }
    for (const [field, value] of Object.entries(fields ?? {})) {
      const key = `execution.sandbox.providers.${name}.${field}`;
      if (!isSandboxProviderSecret(name, field)) set(key, value);
      else if (value === null) deleteKeys.push(key);
      else if (value !== undefined && value !== '') set(key, value);
    }
  }
  setList('execution.sandbox.workloads', s.workloads);
  const seed = s.seed ?? {};
  set('execution.sandbox.seed.git.url', seed.url);
  set('execution.sandbox.seed.git.ref', seed.ref);
  set('execution.sandbox.seed.git.depth', seed.depth);
  set('execution.sandbox.seed.reuseSnapshot', seed.reuseSnapshot);
  // Write-only like a provider credential: vaulted by ConfigRepository at
  // `execution/sandbox/git_token` (`secretRefForConfigKey`, @ethosagent/config).
  if (seed.tokenSecret === null) deleteKeys.push('execution.sandbox.seed.git.tokenSecret');
  else if (seed.tokenSecret) set('execution.sandbox.seed.git.tokenSecret', seed.tokenSecret);
}

/**
 * A plugin provider's fields (plan 08 Task 3.4), validated SERVER-SIDE against what the plugin
 * declared (`SandboxProviderRegistry.describe`, the serving loop's registry): an undeclared key
 * is refused, a value must pass `pluginSettingValueError` (min, max, options). A `secret` field
 * is write-only: blank keeps it, null clears it, a value is vaulted HERE at
 * `execution/<pluginId>/<name>/<key>` and only its `${secrets:…}` reference reaches config.yaml
 * (the ref minter names no plugin key, @ethosagent/config `secretRefForConfigKey`). Pinned by
 * `__tests__/services/config-sandbox-plugin.service.test.ts`.
 */
async function setPluginProvider(
  set: (key: string, v: string | null | undefined) => void,
  deleteKeys: string[],
  name: string,
  fields: Record<string, string | null | undefined>,
  deps: Pick<ConfigServiceOptions, 'secrets' | 'sandboxProviders'>,
): Promise<void> {
  const registry = deps.sandboxProviders?.();
  const declared = registry?.get(name) ? registry.describe?.(name)?.settings : undefined;
  for (const [key, value] of Object.entries(fields)) {
    const at = `execution.sandbox.providers.${name}.${key}`;
    if (value === undefined) continue;
    // Clearing a key is always allowed: it is how an unclaimed (undeclared) key is removed.
    if (value === null && !declared?.some((f) => f.key === key && f.kind === 'secret')) {
      deleteKeys.push(at);
      continue;
    }
    if (!declared) invalidValue(at, `is not a setting: no loaded plugin provider '${name}'`);
    const field = declared.find((f) => f.key === key);
    if (!field) invalidValue(at, `is not a setting ${name} declares`);
    if (field.kind !== 'secret') {
      const why = value === null || value === '' ? null : pluginSettingValueError(field, value);
      if (why) invalidValue(at, why);
      set(at, value);
      continue;
    }
    if (value === null) deleteKeys.push(at);
    if (value === null || value === '') continue;
    const ref = pluginSandboxSecretRef(name, key);
    if (value.includes('${secrets:')) {
      const refused = sandboxSecretRefError(value, at, ref);
      if (refused) invalidValue(at, refused);
      set(at, value);
      continue;
    }
    if (!deps.secrets) invalidValue(at, 'cannot be saved: this server has no vault');
    await deps.secrets.set(ref, value);
    set(at, `\${secrets:${ref}}`);
  }
}
