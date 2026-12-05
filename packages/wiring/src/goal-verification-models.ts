// Which model families the goal verifier's judge panel must avoid, and which provider an alias names.
// Pure functions over the config (plan 03-verifier-first-goals D7, task B4's carry): no I/O, so each
// rule is pinned by __tests__/goal-verification-models.test.ts.
//
// Worker families = the families of the `default` and `deep` roles (what a goal's attempts run on),
// plus the personality's own `model` declaration. `goals.verifier.families.<alias>` overrides apply to
// every alias, so an operator can classify a local alias. A family that cannot be classified is
// 'unknown', and an unknown worker family makes every cross-family pick impossible
// (`pickCrossFamilyJudge` -> `worker_unknown`): the operator is told which alias to classify.

import { type JudgeCandidate, type ModelFamily, modelFamily } from '@ethosagent/goal-verifier';
import {
  MODEL_ROLE_NAMES,
  type ModelRegistry,
  type ModelRegistryEntry,
  type ModelRoleName,
  type PersonalityConfig,
} from '@ethosagent/types';
import type { WiringConfig } from './index';
import { findProviderEntry, type ProviderEntryConfig, providerEntries } from './model-test';

export interface ModelsConfig extends ProviderEntryConfig {
  modelRegistry?: ModelRegistry;
  modelRouting?: Record<string, string>;
}

const isModelRole = (v: string): v is ModelRoleName =>
  (MODEL_ROLE_NAMES as readonly string[]).includes(v);

/** What one alias is: its registry entry, and the provider entry it names (type + key). */
function resolveAlias(
  config: ModelsConfig,
  alias: string,
): { entry: ModelRegistryEntry; providerKey: string; providerType: string } | null {
  const entry = config.modelRegistry?.entries[alias];
  if (!entry) return null;
  const provider = findProviderEntry(config, entry.provider);
  return { entry, providerKey: entry.provider, providerType: provider?.entry.provider ?? '' };
}

/** The alias a role resolves to: its binding, else the registry `default`. */
function aliasForRole(registry: ModelRegistry, role: 'default' | 'deep'): string | undefined {
  return registry.roles[role] ?? registry.default;
}

export interface WorkerFamilies {
  families: ReadonlySet<ModelFamily>;
  /** The family of the worker's default model: what the "same family" judge slot is labelled. */
  primary: ModelFamily;
  /** Aliases (or `'<legacy model>'`) whose family could not be classified: tell the operator. */
  unknown: readonly string[];
}

/**
 * The model families of the worker for `personalityId`. With a registry: the `default` and `deep` role
 * aliases and the personality's own `model` (a role or an alias). Without one (the legacy single model):
 * `config.model`, or the personality's `modelRouting` entry.
 */
export function workerFamilies(
  config: ModelsConfig,
  personality: Pick<PersonalityConfig, 'model'> | undefined,
  personalityId: string,
  overrides: Readonly<Record<string, string>>,
): WorkerFamilies {
  const families = new Set<ModelFamily>();
  const unknown: string[] = [];
  let primary: ModelFamily = 'unknown';
  const add = (family: ModelFamily, label: string, isPrimary: boolean): void => {
    families.add(family);
    if (family === 'unknown') unknown.push(label);
    if (isPrimary) primary = family;
  };

  const registry = config.modelRegistry;
  if (registry && Object.keys(registry.entries).length > 0) {
    const aliases: Array<{ alias: string; primary: boolean }> = [];
    const defaultAlias = aliasForRole(registry, 'default');
    if (defaultAlias) aliases.push({ alias: defaultAlias, primary: true });
    const deepAlias = aliasForRole(registry, 'deep');
    if (deepAlias) aliases.push({ alias: deepAlias, primary: false });
    const declared = typeof personality?.model === 'string' ? personality.model : undefined;
    if (declared) {
      const alias = isModelRole(declared) ? registry.roles[declared] : declared;
      if (alias) aliases.push({ alias, primary: false });
    }
    const seen = new Set<string>();
    for (const { alias, primary: isPrimary } of aliases) {
      // The default and deep roles often name one alias: classify, and warn about, it once.
      if (seen.has(alias)) continue;
      seen.add(alias);
      const r = resolveAlias(config, alias);
      if (!r) {
        add('unknown', alias, isPrimary);
        continue;
      }
      add(modelFamily(r.entry.modelId, r.providerType, overrides, alias), alias, isPrimary);
    }
    if (families.size === 0) add('unknown', '(no default model alias)', true);
    return { families, primary, unknown };
  }

  const model = config.modelRouting?.[personalityId] ?? config.model;
  add(modelFamily(model, config.provider, overrides), model, true);
  return { families, primary, unknown };
}

/** The judge candidates `goals.verifier.judge.models` names, in order; an alias the registry lacks is reported, not guessed. */
export function judgeCandidates(
  config: ModelsConfig,
  aliases: readonly string[],
): { candidates: JudgeCandidate[]; missing: string[] } {
  const candidates: JudgeCandidate[] = [];
  const missing: string[] = [];
  for (const alias of aliases) {
    const r = resolveAlias(config, alias);
    if (!r) {
      missing.push(alias);
      continue;
    }
    candidates.push({
      alias,
      providerEntryId: r.providerKey,
      providerType: r.providerType,
      modelId: r.entry.modelId,
    });
  }
  return { candidates, missing };
}

/** D7 fallback: one judge candidate per provider entry with a default model, in chain order (label `provider:<key>`). */
export function providerJudgeCandidates(config: ModelsConfig): JudgeCandidate[] {
  const out: JudgeCandidate[] = [];
  for (const ref of providerEntries(config)) {
    const modelId = ref.entry.model?.trim();
    if (!modelId) continue;
    out.push({
      alias: `provider:${ref.key}`,
      providerEntryId: ref.key,
      providerType: ref.entry.provider,
      modelId,
    });
  }
  return out;
}

/** The single-provider settings that build one alias's LLM (`createLLMFromRegistry` with no chain). */
export interface AliasLlmConfig {
  provider: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  apiVersion?: string;
  region?: string;
  awsProfile?: string;
}

export function aliasLlmConfig(config: ModelsConfig, alias: string): AliasLlmConfig {
  const r = resolveAlias(config, alias);
  if (!r)
    throw new Error(`goals.verifier.judge.models: alias "${alias}" is not in the model registry`);
  const provider = findProviderEntry(config, r.providerKey);
  if (!provider) {
    throw new Error(
      `goals.verifier.judge.models: alias "${alias}" names provider entry "${r.providerKey}", which this config does not have`,
    );
  }
  const e = provider.entry;
  return {
    provider: e.provider,
    model: r.entry.modelId,
    apiKey: e.apiKey ?? '',
    ...(e.baseUrl !== undefined ? { baseUrl: e.baseUrl } : {}),
    ...(e.apiVersion !== undefined ? { apiVersion: e.apiVersion } : {}),
    ...(e.region !== undefined ? { region: e.region } : {}),
    ...(e.awsProfile !== undefined ? { awsProfile: e.awsProfile } : {}),
  };
}

/** `config` narrowed to one alias: a single provider, no chain, no rotation, no main-model context window. */
export function aliasWiringConfig(config: WiringConfig, alias: string): WiringConfig {
  return {
    ...config,
    ...aliasLlmConfig(config, alias),
    providers: undefined,
    rotationKeys: undefined,
    contextWindow: undefined,
  };
}

/** `config` narrowed to one provider entry's own default model: the twin of `aliasWiringConfig` for the D7 fallback. */
export function providerWiringConfig(config: WiringConfig, providerKey: string): WiringConfig {
  const ref = providerEntries(config).find((e) => e.key === providerKey);
  const modelId = ref?.entry.model?.trim();
  if (!ref || !modelId) {
    throw new Error(
      `goal verifier judge fallback: provider entry "${providerKey}" is not in this config or has no default model`,
    );
  }
  const e = ref.entry;
  return {
    ...config,
    provider: e.provider,
    model: modelId,
    apiKey: e.apiKey ?? '',
    ...(e.baseUrl !== undefined ? { baseUrl: e.baseUrl } : {}),
    ...(e.apiVersion !== undefined ? { apiVersion: e.apiVersion } : {}),
    ...(e.region !== undefined ? { region: e.region } : {}),
    ...(e.awsProfile !== undefined ? { awsProfile: e.awsProfile } : {}),
    providers: undefined,
    rotationKeys: undefined,
    contextWindow: undefined,
  };
}
