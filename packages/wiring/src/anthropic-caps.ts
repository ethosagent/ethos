import { pressureGateTokens } from '@ethosagent/core';
import { anthropicContextTokens, DEFAULT_MAX_OUTPUT_TOKENS } from '@ethosagent/llm-anthropic';
import type { Logger } from '@ethosagent/types';
import type { WiringConfig } from './index';
import {
  lookupContextWindow,
  lookupProfile,
  mergeModelProfile,
  resolveCompactionGate,
} from './model-catalog';

/**
 * Item 7 (D32) — the server-compaction setting for one provider entry, or
 * `undefined` when it compacts locally. Honoured only for `anthropic`: any
 * other provider with the flag gets a warning and local compaction. The
 * trigger defaults to the local gate's own threshold for the model
 * (`pressureGateTokens` over the provider's reported window, with the resolved
 * `compaction.pressure` and `compaction.maxContextTokens`), so the switch
 * changes WHO compacts, not WHEN. `windowTokens` is the window the provider
 * reports (the resolved `contextWindow`-config-or-catalog window); absent →
 * `anthropicContextTokens`, the 200K fallback.
 */
export function serverCompactionFor(
  cfg: {
    provider: string;
    model: string;
    serverCompaction?: boolean;
    serverCompactionTriggerTokens?: number;
  },
  config: WiringConfig,
  log: Logger,
  windowTokens: number | undefined,
): ServerCompactionSetting | undefined {
  if (cfg.serverCompaction !== true) return undefined;
  if (cfg.provider !== 'anthropic') {
    log.warn(
      `providers: serverCompaction is honoured only on an anthropic entry; the "${cfg.provider}" ` +
        'entry compacts locally.',
    );
    return undefined;
  }
  const profile = mergeModelProfile(
    lookupProfile(cfg.provider, cfg.model),
    config.models?.[`${cfg.provider}/${cfg.model}`],
  );
  const triggerTokens =
    cfg.serverCompactionTriggerTokens ??
    pressureGateTokens(
      windowTokens ?? anthropicContextTokens(cfg.model),
      resolveCompactionGate(profile, config.compaction)?.pressure,
      config.compaction?.maxContextTokens,
      profile?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    );
  return { triggerTokens, triggerCapFor: anthropicTriggerCapFor(config) };
}

/** What `serverCompactionFor` hands the provider: the trigger for the entry's
 *  own model, and the bound a `modelOverride` to another model clamps it to. */
export interface ServerCompactionSetting {
  triggerTokens: number;
  triggerCapFor: (model: string) => number;
}

/**
 * V5-6 — the most a server-compaction trigger may be for a `modelOverride`:
 * the local gate's threshold for THAT model (`pressureGateTokens` over its
 * catalog window, its resolved pressure, the global ceiling and its output
 * cap — the reserve `evaluateGate` takes). `AnthropicProvider.triggerFor`
 * sends `min(trigger, cap)`, so an explicit trigger that already fits the
 * override is kept and only a larger one is lowered. Pinned by
 * __tests__/anthropic-context-window-catalog.test.ts.
 */
export function anthropicTriggerCapFor(config: WiringConfig): (model: string) => number {
  return (model) => {
    const profile = mergeModelProfile(
      lookupProfile('anthropic', model),
      config.models?.[`anthropic/${model}`],
    );
    return pressureGateTokens(
      anthropicContextWindowFor(model) ?? anthropicContextTokens(model),
      resolveCompactionGate(profile, config.compaction)?.pressure,
      config.compaction?.maxContextTokens,
      profile?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    );
  };
}

/**
 * The output cap `AnthropicProvider` sends for a `CompletionOptions.modelOverride`
 * naming another Claude model: the same catalog-then-config merge the entry's
 * own `maxOutputTokens` gets, keyed on the overriding model. Without it an
 * override inherited the configured model's cap (Opus 128000 → Haiku 4.5,
 * whose cap is 64000). Pinned by __tests__/anthropic-output-cap-catalog.test.ts.
 */
export function anthropicOutputCapFor(config: WiringConfig): (model: string) => number | undefined {
  return (model) =>
    mergeModelProfile(lookupProfile('anthropic', model), config.models?.[`anthropic/${model}`])
      ?.maxOutputTokens;
}

/**
 * The context window `AnthropicProvider` scales the server-compaction trigger
 * by for a `CompletionOptions.modelOverride` naming another Claude model: the
 * model catalog's window for it. Pinned by
 * __tests__/anthropic-context-window-catalog.test.ts.
 */
export function anthropicContextWindowFor(model: string): number | undefined {
  return lookupContextWindow('anthropic', model);
}

/**
 * The window the rotation pool reports: the same `contextWindow` config >
 * catalog precedence `resolveOne` applies through `resolveContextWindow`
 * (hosted Anthropic is never probed). Absent → the provider's 200K fallback.
 */
export function anthropicPoolWindow(config: WiringConfig): number | undefined {
  return config.contextWindow ?? lookupContextWindow('anthropic', config.model);
}
