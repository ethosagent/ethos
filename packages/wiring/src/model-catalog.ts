import type { ModelProfile } from '@ethosagent/types';
import type { ModelCatalogEntry } from './model-catalog-entry';
import { FRONTIER_MODEL_ROWS } from './model-catalog-rows-frontier';
import { MORE_MODEL_ROWS } from './model-catalog-rows-more';

export type { ModelProfile, ModelSampling } from '@ethosagent/types';
export type { ModelCatalogEntry } from './model-catalog-entry';

/** Context window below which a warning is shown in the model picker. */
export const MIN_CONTEXT_WINDOW = 64_000;

/** Every bundled model row, in catalog order. The rows (and their per-vendor
 *  source notes) live in model-catalog-rows-frontier.ts (Anthropic, OpenAI,
 *  OpenRouter, Azure) and model-catalog-rows-more.ts (Gemini through xAI). */
export const MODEL_CATALOG: ModelCatalogEntry[] = [...FRONTIER_MODEL_ROWS, ...MORE_MODEL_ROWS];

/**
 * Lane 0 — provider-level window defaults for runtimes whose model set is
 * operator-defined. vLLM serves whatever `--max-model-len` the operator set at
 * launch, so there is no honest per-model catalog row — the probe reads the
 * real `max_model_len` from `GET /v1/models`, and this default is only the
 * conservative fallback when both the probe and explicit config are silent.
 * (32,768 = ARCH_WINDOW_CAP_TOKENS — already at the local architecture cap,
 * so the cap never has to fire on it.)
 */
export const PROVIDER_WINDOW_DEFAULTS: Record<string, number> = {
  vllm: 32_768,
};

/**
 * True once `now` (UTC calendar day) has reached the row's `retiresOn`. A row
 * without `retiresOn` is never retired. `YYYY-MM-DD` strings compare
 * lexicographically, so the check is a string comparison.
 */
export function isModelRetired(entry: { retiresOn?: string }, now: Date = new Date()): boolean {
  if (entry.retiresOn === undefined) return false;
  return now.toISOString().slice(0, 10) >= entry.retiresOn;
}

/**
 * The rows a picker or catalog listing may show: every row whose retirement
 * date has not been reached. Evaluated per call, so a long-running process
 * hides a model on its retirement day without a restart. Lookups never go
 * through this — a config naming a hidden model still resolves.
 */
export function listedModels<T extends { retiresOn?: string }>(
  entries: readonly T[],
  now: Date = new Date(),
): T[] {
  return entries.filter((m) => !isModelRetired(m, now));
}

/** The listed (not yet retired) rows for one provider — what pickers show. */
export function getModelsForProvider(
  providerId: string,
  now: Date = new Date(),
): ModelCatalogEntry[] {
  return listedModels(
    MODEL_CATALOG.filter((m) => m.providerId === providerId),
    now,
  );
}

/**
 * Look up the context window for a `(providerId, modelId)` pair. Returns
 * `undefined` on a miss so callers can fall back to the provider default rather
 * than crash. Shared by the model picker and the provider factories so the
 * lookup lives in exactly one place (M1b).
 */
export function lookupContextWindow(providerId: string, modelId: string): number | undefined {
  return MODEL_CATALOG.find((m) => m.providerId === providerId && m.modelId === modelId)
    ?.contextWindow;
}

/**
 * The catalog's `label` and `contextWindow` for a `(providerId, modelId)` pair,
 * or `undefined` on a miss — the `CatalogModelLookup` `@ethosagent/config`'s
 * chain-model importer (`planChainModelImport`) takes, so the importer prefills
 * a registry entry from the same catalog every other surface reads. The catalog
 * carries no cost, so none is returned.
 */
export function lookupCatalogModel(
  providerId: string,
  modelId: string,
): { label: string; contextWindow: number } | undefined {
  const entry = MODEL_CATALOG.find((m) => m.providerId === providerId && m.modelId === modelId);
  return entry ? { label: entry.label, contextWindow: entry.contextWindow } : undefined;
}

/**
 * D11c — the catalog `modelId` a legacy personality declaration names, on ANY
 * provider, or `undefined`. Injected into `ModelResolutionContext.catalogModelId`
 * by `build-agent-loop.ts` and `tier-diagnostics.ts`, and read only by the
 * family rows of `mapLegacyModelDeclaration` (`packages/core/src/model-resolution.ts`).
 *
 * An exact id wins. Otherwise an UNDATED vendor alias names its dated snapshot —
 * `claude-opus-4-5` is how Anthropic addresses `claude-opus-4-5-20251101`,
 * which is the only form this catalog carries — so an id followed by exactly
 * `-YYYYMMDD` counts. Nothing looser: a near-miss is a typo, and the shim must
 * not guess about one. Bundled catalog only, the same one `lookupContextWindow`
 * reads. Deleted with the shim at `0.10.0`.
 */
export function lookupLegacyCatalogModelId(declared: string): string | undefined {
  const exact = MODEL_CATALOG.find((m) => m.modelId === declared);
  if (exact) return exact.modelId;
  const dated = MODEL_CATALOG.find(
    (m) =>
      m.modelId.startsWith(`${declared}-`) && /^\d{8}$/.test(m.modelId.slice(declared.length + 1)),
  );
  return dated?.modelId;
}

/**
 * Look up the per-model `profile` for a `(providerId, modelId)` pair. Same
 * lookup shape as {@link lookupContextWindow} (DRY). Returns `undefined` on a
 * miss OR when the entry carries no profile — callers then apply no defaults.
 */
export function lookupProfile(providerId: string, modelId: string): ModelProfile | undefined {
  return MODEL_CATALOG.find((m) => m.providerId === providerId && m.modelId === modelId)?.profile;
}

/**
 * Merge a config `models:` override OVER a catalog `profile`. The override wins
 * field-by-field (per-key for sampling). Precedence within §7: config override
 * beats catalog. Returns `undefined` when neither side sets anything.
 */
export function mergeModelProfile(
  base: ModelProfile | undefined,
  override: ModelProfile | undefined,
): ModelProfile | undefined {
  if (!base && !override) return undefined;
  const merged: ModelProfile = {};
  const sampling = { ...base?.sampling, ...override?.sampling };
  if (Object.keys(sampling).length > 0) merged.sampling = sampling;
  const toolCallFormat = override?.toolCallFormat ?? base?.toolCallFormat;
  if (toolCallFormat !== undefined) merged.toolCallFormat = toolCallFormat;
  const maxOutputTokens = override?.maxOutputTokens ?? base?.maxOutputTokens;
  if (maxOutputTokens !== undefined) merged.maxOutputTokens = maxOutputTokens;
  const structuredOutput = override?.structuredOutput ?? base?.structuredOutput;
  if (structuredOutput !== undefined) merged.structuredOutput = structuredOutput;
  const parseThinkTags = override?.parseThinkTags ?? base?.parseThinkTags;
  if (parseThinkTags !== undefined) merged.parseThinkTags = parseThinkTags;
  // §5 — merge compaction per-field (override wins per key) so a partial
  // override (e.g. only `pressure`) keeps the base `target`.
  const compaction = { ...base?.compaction, ...override?.compaction };
  if (Object.keys(compaction).length > 0) merged.compaction = compaction;
  const charsPerToken = override?.charsPerToken ?? base?.charsPerToken;
  if (charsPerToken !== undefined) merged.charsPerToken = charsPerToken;
  // §2 — merge promptBudget per-field (override wins per key) so a partial
  // override keeps the base's other knobs.
  const promptBudget = { ...base?.promptBudget, ...override?.promptBudget };
  if (Object.keys(promptBudget).length > 0) merged.promptBudget = promptBudget;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * §5 — resolve the effective compaction gate config for a model. Precedence:
 * per-model `profile.compaction` > global `compaction:` config > the gate's
 * hardcoded 0.8/0.7 defaults (applied downstream in the gate, so both-absent
 * yields `undefined` here and the gate stays byte-identical to today).
 * `charsPerToken` is per-model only. Returns `undefined` when nothing is set.
 */
export function resolveCompactionGate(
  profile: ModelProfile | undefined,
  global: { pressure?: number; target?: number } | undefined,
): { pressure?: number; target?: number; charsPerToken?: number } | undefined {
  const pressure = profile?.compaction?.pressure ?? global?.pressure;
  const target = profile?.compaction?.target ?? global?.target;
  const charsPerToken = profile?.charsPerToken;
  if (pressure === undefined && target === undefined && charsPerToken === undefined) {
    return undefined;
  }
  return {
    ...(pressure !== undefined ? { pressure } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(charsPerToken !== undefined ? { charsPerToken } : {}),
  };
}

/**
 * Window (tokens) at or above which a model counts as "frontier" for the
 * purpose of picking a default context engine. Below it — mid / small / local —
 * we never DEFAULT to LLM self-summarization; deterministic `drop_oldest` (plus
 * the always-on Phase 1 tool-result aging) carries the load instead.
 */
export const FRONTIER_WINDOW_TOKENS = 128_000;

/**
 * Phase 3 — per-model-class default context engine, used only when the
 * personality declares no `context_engine`. Frontier models with a wired
 * summarizer (`auxiliary.compression.model`) default to `semantic_summary`;
 * everything else — mid, small, and local models — defaults to `drop_oldest`.
 * This keeps weak/local models on deterministic reductions.
 */
export function resolveDefaultContextEngine(
  contextWindow: number | undefined,
  summarizerWired: boolean,
): 'semantic_summary' | 'drop_oldest' {
  const window = contextWindow ?? 0;
  if (summarizerWired && window >= FRONTIER_WINDOW_TOKENS) return 'semantic_summary';
  return 'drop_oldest';
}

/**
 * Phase 4 — a model at or below this window always enters small-window mode.
 * Below ~32k the fixed prompt overhead (SOUL + tools) leaves too little room
 * for history; the mode swaps to index-not-content memory, a compact prelude,
 * forced-index skills, and a scaled history limit.
 */
export const SMALL_WINDOW_MAX_TOKENS = 32_000;

/**
 * Phase 4 — ratio trigger. On a LARGER window, small-window mode still activates
 * when the measured static sections (system + tools) exceed this fraction of the
 * window — the "big SOUL / big toolset on a mid model" case a fixed 32k cutoff
 * would miss.
 */
export const SMALL_WINDOW_STATIC_RATIO = 0.4;

/**
 * Phase 4 — decide whether small-window mode is active. Pure and static-input
 * only (window + measured static overhead), so the decision is resolved ONCE per
 * loop and never varies per turn — the prompt prefix stays byte-stable.
 * `override` from config forces the mode on/off; `auto` (default) applies the
 * window + ratio triggers.
 */
export function resolveSmallWindowMode(opts: {
  contextWindow: number | undefined;
  staticTokens: number;
  override?: 'auto' | 'on' | 'off';
}): boolean {
  if (opts.override === 'on') return true;
  if (opts.override === 'off') return false;
  const window = opts.contextWindow ?? 0;
  if (window <= 0) return false;
  if (window <= SMALL_WINDOW_MAX_TOKENS) return true;
  return opts.staticTokens / window > SMALL_WINDOW_STATIC_RATIO;
}

/**
 * Phase 4 — scale the history message limit to the window. Frontier windows keep
 * the default 200; smaller windows get proportionally fewer messages
 * (~1 per 400 tokens), clamped to [40, 200] so a tiny window still keeps a
 * usable recent tail.
 */
export function scaleHistoryLimit(contextWindow: number | undefined): number {
  const window = contextWindow ?? 0;
  if (window <= 0 || window >= FRONTIER_WINDOW_TOKENS) return 200;
  return Math.min(200, Math.max(40, Math.round(window / 400)));
}

export function getDefaultModel(
  providerId: string,
  now: Date = new Date(),
): ModelCatalogEntry | undefined {
  const models = getModelsForProvider(providerId, now);
  return models.find((m) => m.default) ?? models[0];
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${tokens / 1_000_000}M ctx`;
  return `${Math.round(tokens / 1_000)}k ctx`;
}
