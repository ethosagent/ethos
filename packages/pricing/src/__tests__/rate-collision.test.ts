import { describe, expect, it } from 'vitest';
import { estimateCost, findRate } from '../index';

// ---------------------------------------------------------------------------
// Resolved-id guard
// ---------------------------------------------------------------------------
//
// `findRate` is a substring test over an ORDERED list with no provider
// dimension, so adding a row can reprice an id that belongs to a different
// provider — `x-ai/grok-4.6` contains `grok-4.6`, and
// packages/wiring/scripts/sources/openrouter.ts allowlists the `x-ai/grok`
// prefix, so that id is reachable today.
//
// This asserts over RESOLVED IDS, not rows. A test asserting "no existing row
// changes rate" passes vacuously in exactly the case that matters: no row
// changes, a previously-unpriced ID becomes priced. Pin the id -> outcome map
// instead, so the next row addition has to come here and say so out loud.
//
// The xAI rows decline that collision with `excludeIdsContaining: ['x-ai/']`,
// so the OpenRouter-routed ids below still resolve to no row at all.
describe('findRate — resolved-id collision guard', () => {
  /** `prefix: null` means the id resolves to no row at all (basis `unknown`). */
  const RESOLVED_IDS: ReadonlyArray<{ id: string; prefix: string | null }> = [
    // xAI direct — the ids this change exists to price.
    { id: 'grok-4.7', prefix: 'grok-4.7' },
    { id: 'grok-4.6', prefix: 'grok-4.6' },
    { id: 'grok-4.5', prefix: 'grok-4.5' },
    { id: 'grok-4.3', prefix: 'grok-4.3' },
    { id: 'grok-build-0.1', prefix: 'grok-build-0.1' },
    // Undated ids are what the catalog carries, but xAI also serves dated ones.
    { id: 'grok-4.6-0709', prefix: 'grok-4.6' },
    // Not priced: no row, and none is guessed from a sibling.
    { id: 'grok-3', prefix: null },
    { id: 'grok-2-vision-1212', prefix: null },
    // OpenRouter — allowlisted by `x-ai/grok`, so reachable. NOT priced off the
    // xAI rows: those carry xAI's direct list price, which is not what
    // OpenRouter charges. An honest unknown, decided in table.ts.
    { id: 'x-ai/grok-4.7', prefix: null },
    { id: 'x-ai/grok-4.6', prefix: null },
    { id: 'x-ai/grok-4.5', prefix: null },
    { id: 'x-ai/grok-4.3', prefix: null },
    { id: 'x-ai/grok-build-0.1', prefix: null },
    { id: 'x-ai/grok-3', prefix: null },
    // Everything else reachable through OpenRouter's allowlist: unchanged.
    { id: 'anthropic/claude-sonnet-4-6', prefix: 'claude-sonnet-4-6' },
    { id: 'anthropic/claude-opus-4-7', prefix: 'claude-opus-4-7' },
    { id: 'google/gemini-2.5-pro', prefix: 'gemini-2.5-pro' },
    { id: 'openai/gpt-4o-mini', prefix: 'gpt-4o-mini' },
    { id: 'deepseek/deepseek-chat', prefix: 'deepseek-chat' },
    // The 2026-09-28 DeepSeek rows carry DeepSeek's direct price and exclude
    // reseller ids, so the OpenRouter and Together ids stay unpriced.
    { id: 'deepseek/deepseek-v4-pro-0813', prefix: null },
    { id: 'deepseek/deepseek-v4.1-flash', prefix: null },
    { id: 'deepseek-ai/DeepSeek-V4-Pro-0813', prefix: null },
    // Known limitation (table.ts): Azure's deployment name has no reseller
    // prefix, so it prices at DeepSeek's direct rate.
    { id: 'DeepSeek-V4-Pro', prefix: 'deepseek-v4-pro' },
    // Unpriced on purpose (table.ts, "Unpriced catalog rows"): Groq's ids are
    // byte-identical to OpenRouter's, and Azure publishes no DeepSeek-V4-Flash
    // rate in text.
    { id: 'openai/gpt-oss-120b', prefix: null },
    { id: 'openai/gpt-oss-20b', prefix: null },
    { id: 'qwen/qwen3.8-27b', prefix: null },
    { id: 'DeepSeek-V4-Flash', prefix: null },
    { id: 'anthropic/claude-opus-5.5', prefix: 'claude-opus-5-5' },
    { id: 'openai/gpt-6-sol', prefix: 'gpt-6-sol' },
    // 2026-12-05 OpenRouter rows: Claude dotted ids normalise to their dashed
    // rows; Google/OpenAI ids price off the direct rows as gemini-3.8-flash and
    // gpt-6-sol already did; the DeepSeek id stays a reseller unknown.
    { id: 'anthropic/claude-sonnet-5.5', prefix: 'claude-sonnet-5-5' },
    { id: 'anthropic/claude-fable-5.2', prefix: 'claude-fable-5-2' },
    { id: 'anthropic/claude-haiku-5.5', prefix: 'claude-haiku-5-5' },
    { id: 'openai/gpt-6.2-sol', prefix: 'gpt-6.2-sol' },
    { id: 'openai/gpt-6.2-astra', prefix: 'gpt-6.2-astra' },
    { id: 'openai/gpt-6.3-astra', prefix: 'gpt-6.3-astra' },
    { id: 'google/gemini-4-hydrogen', prefix: 'gemini-4-hydrogen' },
    { id: 'google/gemini-4-carbon', prefix: 'gemini-4-carbon' },
    { id: 'deepseek/deepseek-v4.1-flash-1017', prefix: null },
    // Older dated Mistral Small ids keep the bare row; only Small 4's ids reprice.
    { id: 'mistral-small-2506', prefix: 'mistral-small' },
    { id: 'mistral-small-2603', prefix: 'mistral-small-2603' },
    { id: 'google/gemini-3.8-flash', prefix: 'gemini-3.8-flash' },
    { id: 'qwen/qwen3.8-max-0902', prefix: null },
    { id: 'mistralai/mistral-large', prefix: 'mistral-large' },
    { id: 'meta-llama/llama-3.3-70b-instruct', prefix: null },
    { id: 'moonshotai/kimi-k2.6', prefix: null },
    // Direct ids on other providers, and the local pulls that must stay unpriced.
    { id: 'claude-sonnet-4-6', prefix: 'claude-sonnet-4-6' },
    { id: 'us.anthropic.claude-sonnet-4-20250514-v1:0', prefix: 'claude-sonnet-4' },
    { id: 'gpt-5.4', prefix: 'gpt-5.4' },
    { id: 'llama3.2', prefix: null },
    { id: 'mistral', prefix: null },
    { id: 'qwen3-coder', prefix: null },
    // TypeSafe Jev — the alias and a pinned version both price off one row.
    { id: 'jev-latest', prefix: 'jev-' },
    { id: 'jev-1.13.0', prefix: 'jev-' },
  ];

  /**
   * The complete set of ids allowed to price off an xAI row: direct xAI ids
   * only, because those rows carry xAI's DIRECT list price. Nothing reached
   * through a reseller route belongs here — adding one means claiming that
   * reseller bills at xAI's rate, which is the claim table.ts declined to make.
   * Widening this set is a pricing decision, not a test fix.
   */
  const PRICED_VIA_XAI_ROW = new Set([
    'grok-4.6',
    'grok-4.5',
    'grok-4.3',
    'grok-build-0.1',
    'grok-4.6-0709',
  ]);

  const XAI_PREFIXES = new Set(['grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-build-0.1']);

  it('resolves every reachable id to exactly the pinned row', () => {
    for (const { id, prefix } of RESOLVED_IDS) {
      expect(findRate(id)?.prefix ?? null, `id: ${id}`).toBe(prefix);
    }
  });

  it('reports the pinned basis for every reachable id', () => {
    for (const { id, prefix } of RESOLVED_IDS) {
      const { basis } = estimateCost(id, { inputTokens: 1000, outputTokens: 1000 });
      expect(basis, `id: ${id}`).toBe(prefix === null ? 'unknown' : 'priced');
    }
  });

  it('prices no id off an xAI row beyond the decided set', () => {
    const viaXaiRow = RESOLVED_IDS.filter(
      ({ prefix }) => prefix !== null && XAI_PREFIXES.has(prefix),
    )
      .map(({ id }) => id)
      .sort();
    expect(viaXaiRow).toEqual([...PRICED_VIA_XAI_ROW].sort());
  });

  it('keeps a reseller-routed Grok id unknown at every prompt size', () => {
    // The tier break must not become a second way in: an excluded row is not
    // consulted at all, so a 300K-token OpenRouter turn is still $0/unknown
    // while the same prompt on the direct id bills at the above-threshold rate.
    const long = { inputTokens: 300_000, outputTokens: 1000 };
    expect(estimateCost('x-ai/grok-4.6', long)).toEqual({ costUsd: 0, basis: 'unknown' });
    expect(estimateCost('grok-4.6', long).costUsd).toBeCloseTo(
      (300_000 * 4 + 1000 * 12) / 1_000_000,
      12,
    );
  });

  it('leaves a non-xAI id resolving to a non-xAI row', () => {
    // The reverse collision: an xAI row must not swallow another provider's id.
    for (const { id, prefix } of RESOLVED_IDS) {
      if (id.includes('grok')) continue;
      expect(prefix === null || !XAI_PREFIXES.has(prefix), `id: ${id}`).toBe(true);
    }
  });
});
