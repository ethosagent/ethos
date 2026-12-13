import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  estimateCost,
  findRate,
  resetUnknownModelReports,
  setUnknownModelReporter,
} from '../index';

describe('estimateCost — cache-aware rates', () => {
  it('prices each token bucket at its own rate', () => {
    // claude-sonnet-4: 3 / 15 / 0.3 / 3.75 per 1M.
    // 1000*3 + 500*15 + 2000*0.3 + 400*3.75 = 3000 + 7500 + 600 + 1500 = 12_600
    const { costUsd, basis } = estimateCost('claude-sonnet-4-6', {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 2000,
      cacheCreationTokens: 400,
    });
    expect(basis).toBe('priced');
    expect(costUsd).toBeCloseTo(12_600 / 1_000_000, 12);
  });

  it('does not price cache reads as ordinary input', () => {
    // The regression this package exists to prevent: a cached-heavy turn priced
    // at the input rate reports ~10x its real cost on Anthropic.
    const asInput = estimateCost('claude-sonnet-4-6', {
      inputTokens: 10_000,
      outputTokens: 0,
    });
    const asCacheRead = estimateCost('claude-sonnet-4-6', {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 10_000,
    });
    expect(asCacheRead.costUsd).toBeLessThan(asInput.costUsd);
    expect(asCacheRead.costUsd).toBeCloseTo(asInput.costUsd / 10, 12);
  });

  it('prices cache creation above ordinary input', () => {
    const asInput = estimateCost('claude-opus-4-7', { inputTokens: 10_000, outputTokens: 0 });
    const asCacheWrite = estimateCost('claude-opus-4-7', {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 10_000,
    });
    expect(asCacheWrite.costUsd).toBeGreaterThan(asInput.costUsd);
  });

  it('treats missing cache buckets as zero', () => {
    // gpt-4o-mini: 0.15 / 0.6 → 1000*0.15 + 1000*0.6 = 750
    const { costUsd } = estimateCost('gpt-4o-mini', { inputTokens: 1000, outputTokens: 1000 });
    expect(costUsd).toBeCloseTo(750 / 1_000_000, 12);
  });

  it('resolves the same model across provider routes', () => {
    const direct = estimateCost('claude-sonnet-4-6', { inputTokens: 1000, outputTokens: 1000 });
    const bedrock = estimateCost('us.anthropic.claude-sonnet-4-20250514-v1:0', {
      inputTokens: 1000,
      outputTokens: 1000,
    });
    const openrouter = estimateCost('anthropic/claude-sonnet-4-6', {
      inputTokens: 1000,
      outputTokens: 1000,
    });
    expect(bedrock).toEqual(direct);
    expect(openrouter).toEqual(direct);
    // Gemini and Bedrock used to be hardcoded to $0 at the transport.
    expect(bedrock.costUsd).toBeGreaterThan(0);
    expect(
      estimateCost('gemini-2.5-pro', { inputTokens: 1000, outputTokens: 1000 }).costUsd,
    ).toBeGreaterThan(0);
  });

  it('prefers the more specific prefix', () => {
    expect(findRate('gpt-4o-mini')?.prefix).toBe('gpt-4o-mini');
    expect(findRate('gpt-4o-2024-08-06')?.prefix).toBe('gpt-4o');
  });
});

describe('estimateCost — unpriced and local models', () => {
  let reported: string[];

  beforeEach(() => {
    reported = [];
    resetUnknownModelReports();
    setUnknownModelReporter((model) => reported.push(model));
  });

  afterEach(() => {
    setUnknownModelReporter(undefined);
    resetUnknownModelReports();
  });

  it('returns 0 for an unknown model instead of guessing', () => {
    const { costUsd, basis } = estimateCost('some-model-nobody-has-heard-of', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(costUsd).toBe(0);
    expect(basis).toBe('unknown');
  });

  it('never silently prices an unrecognised Anthropic model as Sonnet', () => {
    // Pre-fix, llm-anthropic's table fell back to { input: 3, output: 15 } for
    // ANY unmatched id, so a typo or a model released tomorrow invented a
    // Sonnet-shaped invoice out of nothing.
    const unknown = estimateCost('claude-quintuple-9', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    const sonnet = estimateCost('claude-sonnet-4-6', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(sonnet.costUsd).toBeCloseTo(18, 12);
    expect(unknown.costUsd).toBe(0);
    expect(unknown.basis).toBe('unknown');
  });

  it('reports an unknown model exactly once per model per process', () => {
    estimateCost('mystery-model-a', { inputTokens: 10, outputTokens: 10 });
    estimateCost('mystery-model-a', { inputTokens: 99, outputTokens: 99 });
    estimateCost('mystery-model-a', { inputTokens: 1, outputTokens: 1 });
    expect(reported).toEqual(['mystery-model-a']);

    estimateCost('mystery-model-b', { inputTokens: 10, outputTokens: 10 });
    expect(reported).toEqual(['mystery-model-a', 'mystery-model-b']);
  });

  it('never reports a priced model', () => {
    estimateCost('claude-sonnet-4-6', { inputTokens: 10, outputTokens: 10 });
    expect(reported).toEqual([]);
  });

  it('treats a local-runtime call as an intentional $0 with no event', () => {
    const { costUsd, basis } = estimateCost(
      'llama3.2',
      { inputTokens: 100_000, outputTokens: 100_000 },
      { localRuntime: true },
    );
    expect(costUsd).toBe(0);
    expect(basis).toBe('local');
    expect(reported).toEqual([]);
  });

  it('does not bill a hosted rate for a same-named model pulled locally', () => {
    // `deepseek-r1` is both an Ollama pull and a hosted paid model. The runtime
    // signal is the truth; the name is not.
    const hosted = estimateCost('deepseek-r1', { inputTokens: 1_000_000, outputTokens: 0 });
    const local = estimateCost(
      'deepseek-r1',
      { inputTokens: 1_000_000, outputTokens: 0 },
      { localRuntime: true },
    );
    expect(hosted.basis).toBe('priced');
    expect(hosted.costUsd).toBeCloseTo(0.55, 12);
    expect(local.basis).toBe('local');
    expect(local.costUsd).toBe(0);
    expect(reported).toEqual([]);
  });

  it('keeps a model unreported until a sink exists', () => {
    setUnknownModelReporter(undefined);
    estimateCost('late-sink-model', { inputTokens: 1, outputTokens: 1 });
    setUnknownModelReporter((model) => reported.push(model));
    estimateCost('late-sink-model', { inputTokens: 1, outputTokens: 1 });
    expect(reported).toEqual(['late-sink-model']);
  });

  it('survives a throwing sink', () => {
    setUnknownModelReporter(() => {
      throw new Error('observability is down');
    });
    expect(() =>
      estimateCost('exploding-model', { inputTokens: 1, outputTokens: 1 }),
    ).not.toThrow();
  });
});

describe('estimateCost — whole-request tier break', () => {
  // grok-4.6: 2.00 / 6.00 / 0.50 below 200K, 4.00 / 12.00 / 1.00 above.
  it('uses the below-threshold set for a small prompt', () => {
    const { costUsd, basis } = estimateCost('grok-4.6', {
      inputTokens: 100_000,
      outputTokens: 1000,
    });
    expect(basis).toBe('priced');
    expect(costUsd).toBeCloseTo((100_000 * 2 + 1000 * 6) / 1_000_000, 12);
  });

  it('reprices the WHOLE request above the threshold, not just the overage', () => {
    const { costUsd } = estimateCost('grok-4.6', { inputTokens: 250_000, outputTokens: 1000 });
    // Every token at the above-threshold rate — no proration of the first 200K.
    expect(costUsd).toBeCloseTo((250_000 * 4 + 1000 * 12) / 1_000_000, 12);
    const prorated = (200_000 * 2 + 50_000 * 4 + 1000 * 12) / 1_000_000;
    expect(costUsd).toBeGreaterThan(prorated);
  });

  it('doubles across the cliff: a 201K prompt costs 2x a 199K one', () => {
    const under = estimateCost('grok-4.6', { inputTokens: 199_000, outputTokens: 1000 });
    const over = estimateCost('grok-4.6', { inputTokens: 201_000, outputTokens: 1000 });
    // 2K more prompt tokens, ~2.02x the bill — the whole request moved tier.
    expect(over.costUsd / under.costUsd).toBeCloseTo(2, 1);
  });

  it('treats the threshold itself as below it', () => {
    const at = estimateCost('grok-4.6', { inputTokens: 200_000, outputTokens: 0 });
    const above = estimateCost('grok-4.6', { inputTokens: 200_001, outputTokens: 0 });
    expect(at.costUsd).toBeCloseTo((200_000 * 2) / 1_000_000, 12);
    expect(above.costUsd).toBeCloseTo((200_001 * 4) / 1_000_000, 12);
  });

  it('counts cache reads toward the prompt size, not just ordinary input', () => {
    // The regression: a cached 250K-token prompt is still a 250K-token prompt to
    // xAI. Comparing `inputTokens` alone would drop it back to the cheap tier
    // exactly when prompt caching starts working on a long-context turn.
    const { costUsd } = estimateCost('grok-4.6', {
      inputTokens: 100_000,
      outputTokens: 0,
      cacheReadTokens: 150_000,
    });
    expect(costUsd).toBeCloseTo((100_000 * 4 + 150_000 * 1.0) / 1_000_000, 12);
    // Input-only comparison would have billed half this.
    expect(costUsd).toBeCloseTo(((100_000 * 2 + 150_000 * 0.5) * 2) / 1_000_000, 12);
  });

  it('does not let output tokens push a request over the threshold', () => {
    const { costUsd } = estimateCost('grok-4.3', { inputTokens: 1000, outputTokens: 500_000 });
    expect(costUsd).toBeCloseTo((1000 * 1.25 + 500_000 * 2.5) / 1_000_000, 12);
  });

  it('leaves a row without a tier break completely unchanged', () => {
    // A million-token Sonnet prompt still prices flat at $3/1M.
    const sonnet = estimateCost('claude-sonnet-4-6', { inputTokens: 1_000_000, outputTokens: 0 });
    expect(sonnet.costUsd).toBeCloseTo(3, 12);
    expect(findRate('claude-sonnet-4-6')?.tierBreak).toBeUndefined();
    const small = estimateCost('gpt-4o-mini', { inputTokens: 10, outputTokens: 10 });
    const large = estimateCost('gpt-4o-mini', { inputTokens: 10_000_000, outputTokens: 10 });
    expect(large.costUsd - small.costUsd).toBeCloseTo((9_999_990 * 0.15) / 1_000_000, 9);
  });

  it('applies each row own above-threshold rates, not a shared one', () => {
    const above = { inputTokens: 300_000, outputTokens: 1000 };
    expect(estimateCost('grok-4.5', above).costUsd).toBeCloseTo(
      (300_000 * 4 + 1000 * 12) / 1_000_000,
      12,
    );
    expect(estimateCost('grok-4.3', above).costUsd).toBeCloseTo(
      (300_000 * 2.5 + 1000 * 5) / 1_000_000,
      12,
    );
    expect(estimateCost('grok-build-0.1', above).costUsd).toBeCloseTo(
      (300_000 * 2 + 1000 * 4) / 1_000_000,
      12,
    );
  });
});

// ---------------------------------------------------------------------------
// Current-generation rows
// ---------------------------------------------------------------------------
//
// Every row added on 2026-09-05 is pinned by id -> (prefix, input, output) so a
// rate edit or a reordering has to come here and say so. The specificity cases
// are the ones substring matching gets wrong by default: a longer id must reach
// its own row, not the shorter sibling that is also a substring of it.
describe('findRate — current-generation rows', () => {
  const PINNED: ReadonlyArray<{ id: string; prefix: string; input: number; output: number }> = [
    // OpenAI
    { id: 'gpt-6.3-astra', prefix: 'gpt-6.3-astra', input: 8, output: 40 },
    { id: 'gpt-6.2-astra', prefix: 'gpt-6.2-astra', input: 8, output: 40 },
    { id: 'gpt-6.2-sol', prefix: 'gpt-6.2-sol', input: 2, output: 10 },
    { id: 'gpt-6.1-sol', prefix: 'gpt-6.1-sol', input: 2, output: 10 },
    { id: 'gpt-6.1-terra', prefix: 'gpt-6.1-terra', input: 1, output: 5 },
    { id: 'gpt-6-astra', prefix: 'gpt-6-astra', input: 10, output: 50 },
    { id: 'gpt-6-sol', prefix: 'gpt-6-sol', input: 2, output: 10 },
    { id: 'gpt-6-luna', prefix: 'gpt-6-luna', input: 0.1, output: 0.5 },
    { id: 'gpt-5.6-sol', prefix: 'gpt-5.6-sol', input: 5, output: 30 },
    { id: 'gpt-5.6-terra', prefix: 'gpt-5.6-terra', input: 2, output: 12 },
    { id: 'gpt-5.6-luna', prefix: 'gpt-5.6-luna', input: 0.2, output: 1.2 },
    { id: 'gpt-5.5', prefix: 'gpt-5.5', input: 5, output: 30 },
    { id: 'gpt-5.4', prefix: 'gpt-5.4', input: 2.5, output: 15 },
    { id: 'gpt-5.4-mini', prefix: 'gpt-5.4-mini', input: 0.75, output: 4.5 },
    { id: 'gpt-5.3-codex', prefix: 'gpt-5.3-codex', input: 1.75, output: 14 },
    // Anthropic
    { id: 'claude-fable-5-2', prefix: 'claude-fable-5-2', input: 8, output: 40 },
    { id: 'claude-mythos-5-2', prefix: 'claude-mythos-5-2', input: 8, output: 40 },
    { id: 'claude-sonnet-5-5', prefix: 'claude-sonnet-5-5', input: 2, output: 10 },
    { id: 'claude-haiku-5-5', prefix: 'claude-haiku-5-5', input: 0.1, output: 0.5 },
    { id: 'claude-fable-5-1', prefix: 'claude-fable-5-1', input: 10, output: 50 },
    { id: 'claude-fable-5', prefix: 'claude-fable-5', input: 10, output: 50 },
    { id: 'claude-opus-5', prefix: 'claude-opus-5', input: 5, output: 25 },
    { id: 'claude-opus-4-8', prefix: 'claude-opus-4-8', input: 5, output: 25 },
    { id: 'claude-opus-4-7', prefix: 'claude-opus-4-7', input: 5, output: 25 },
    { id: 'claude-opus-4-6', prefix: 'claude-opus-4-6', input: 5, output: 25 },
    { id: 'claude-opus-4-5-20251101', prefix: 'claude-opus-4-5', input: 5, output: 25 },
    { id: 'claude-sonnet-5', prefix: 'claude-sonnet-5', input: 2, output: 10 },
    { id: 'claude-sonnet-4-6', prefix: 'claude-sonnet-4-6', input: 3, output: 15 },
    { id: 'claude-haiku-4-5', prefix: 'claude-haiku-4-5', input: 1, output: 5 },
    // xAI (rows pre-date this change; pinned here so the set is complete)
    { id: 'grok-4.7', prefix: 'grok-4.7', input: 2, output: 6 },
    { id: 'grok-4.6', prefix: 'grok-4.6', input: 2, output: 6 },
    { id: 'grok-4.5', prefix: 'grok-4.5', input: 2, output: 6 },
    { id: 'grok-4.3', prefix: 'grok-4.3', input: 1.25, output: 2.5 },
    { id: 'grok-build-0.1', prefix: 'grok-build-0.1', input: 1, output: 2 },
    // Gemini
    { id: 'gemini-4-carbon', prefix: 'gemini-4-carbon', input: 4, output: 20 },
    { id: 'gemini-4-neon', prefix: 'gemini-4-neon', input: 3, output: 15 },
    { id: 'gemini-4-hydrogen', prefix: 'gemini-4-hydrogen', input: 1.5, output: 7.5 },
    { id: 'gemini-3.8-flash', prefix: 'gemini-3.8-flash', input: 0.75, output: 3.75 },
    { id: 'gemini-3.7-flash', prefix: 'gemini-3.7-flash', input: 0.75, output: 3.75 },
    { id: 'gemini-3.6-flash', prefix: 'gemini-3.6-flash', input: 0.75, output: 3.75 },
    { id: 'gemini-3.5-flash', prefix: 'gemini-3.5-flash', input: 1.5, output: 9 },
    { id: 'gemini-3.5-flash-lite', prefix: 'gemini-3.5-flash-lite', input: 0.3, output: 2.5 },
    { id: 'gemini-3.1-pro-preview', prefix: 'gemini-3.1-pro-preview', input: 2, output: 12 },
    { id: 'gemini-3.1-flash-lite', prefix: 'gemini-3.1-flash-lite', input: 0.25, output: 1.5 },
    { id: 'gemini-3-flash-preview', prefix: 'gemini-3-flash-preview', input: 0.5, output: 3 },
    { id: 'gemini-2.5-flash-lite', prefix: 'gemini-2.5-flash-lite', input: 0.1, output: 0.4 },
    // DeepSeek (standard peak rate — see table.ts)
    { id: 'deepseek-flash', prefix: 'deepseek-flash', input: 0.3, output: 1.2 },
    { id: 'deepseek-v4-pro', prefix: 'deepseek-v4-pro', input: 1.32, output: 3.96 },
    // Mistral
    { id: 'mistral-medium-3-5', prefix: 'mistral-medium-3-5', input: 1.5, output: 7.5 },
    { id: 'mistral-large-4-0', prefix: 'mistral-large-4-0', input: 0.7, output: 2.1 },
    { id: 'mistral-small-latest', prefix: 'mistral-small-latest', input: 0.15, output: 0.6 },
    { id: 'ministral-8b-latest', prefix: 'ministral-8b', input: 0.15, output: 0.15 },
  ];

  it('resolves each current id to its own row at the verified rate', () => {
    for (const { id, prefix, input, output } of PINNED) {
      const rate = findRate(id);
      expect(rate?.prefix, `id: ${id}`).toBe(prefix);
      expect(rate?.input, `id: ${id} input`).toBe(input);
      expect(rate?.output, `id: ${id} output`).toBe(output);
    }
  });

  it('prices every current id (none reports unknown)', () => {
    for (const { id } of PINNED) {
      const { basis, costUsd } = estimateCost(id, { inputTokens: 1000, outputTokens: 1000 });
      expect(basis, `id: ${id}`).toBe('priced');
      expect(costUsd, `id: ${id}`).toBeGreaterThan(0);
    }
  });

  it('reaches the longer id before the shorter sibling it contains', () => {
    // Each pair: the id on the left contains the prefix on the right as a
    // substring, and must NOT resolve to it.
    const CASES: ReadonlyArray<{ id: string; expected: string; not: string }> = [
      { id: 'gpt-5.4-mini', expected: 'gpt-5.4-mini', not: 'gpt-5.4' },
      { id: 'gemini-3.5-flash-lite', expected: 'gemini-3.5-flash-lite', not: 'gemini-3.5-flash' },
      { id: 'claude-fable-5-1', expected: 'claude-fable-5-1', not: 'claude-fable-5' },
      { id: 'claude-opus-4-8', expected: 'claude-opus-4-8', not: 'claude-opus-4' },
      { id: 'claude-opus-4-7', expected: 'claude-opus-4-7', not: 'claude-opus-4' },
      { id: 'claude-opus-4-6', expected: 'claude-opus-4-6', not: 'claude-opus-4' },
      { id: 'claude-opus-4-5-20251101', expected: 'claude-opus-4-5', not: 'claude-opus-4' },
      { id: 'anthropic/claude-opus-5.5', expected: 'claude-opus-5-5', not: 'claude-opus-5' },
      { id: 'gemini-2.5-flash-lite', expected: 'gemini-2.5-flash-lite', not: 'gemini-2.5-flash' },
      { id: 'claude-sonnet-4-6', expected: 'claude-sonnet-4-6', not: 'claude-sonnet-4' },
      { id: 'claude-haiku-4-5', expected: 'claude-haiku-4-5', not: 'claude-haiku-4' },
    ];
    for (const { id, expected, not } of CASES) {
      expect(id.includes(not), `precondition: ${id} contains ${not}`).toBe(true);
      expect(findRate(id)?.prefix, `id: ${id}`).toBe(expected);
    }
  });

  it("prices OpenRouter's dotted Claude ids at the dashed row of the same model", () => {
    // OpenRouter spells Claude versions with a dot (`anthropic/claude-opus-4.8`).
    // Without normalisation the substring test stops at the shorter dashed row
    // (`claude-opus-4`, the retired 15/75 price) — 3x the real Opus 4.8 rate.
    const CASES: ReadonlyArray<{ id: string; expected: string }> = [
      { id: 'anthropic/claude-opus-5.5', expected: 'claude-opus-5-5' },
      { id: 'anthropic/claude-opus-4.8', expected: 'claude-opus-4-8' },
      { id: 'anthropic/claude-opus-4.7', expected: 'claude-opus-4-7' },
      { id: 'anthropic/claude-opus-4.6', expected: 'claude-opus-4-6' },
      { id: 'anthropic/claude-opus-4.5', expected: 'claude-opus-4-5' },
      { id: 'anthropic/claude-haiku-4.5', expected: 'claude-haiku-4-5' },
      { id: 'anthropic/claude-sonnet-4.6', expected: 'claude-sonnet-4-6' },
      { id: 'anthropic/claude-fable-5.1', expected: 'claude-fable-5-1' },
      { id: 'anthropic/claude-mythos-5.1', expected: 'claude-mythos-5-1' },
      { id: 'anthropic/claude-3.5-sonnet', expected: 'claude-3-5-sonnet' },
      { id: 'anthropic/claude-3.7-sonnet', expected: 'claude-3-7-sonnet' },
      { id: 'anthropic/claude-3.5-haiku', expected: 'claude-3-5-haiku' },
    ];
    for (const { id, expected } of CASES) {
      expect(findRate(id)?.prefix, `id: ${id}`).toBe(expected);
    }
    expect(findRate('anthropic/claude-opus-4.8')?.input).toBe(5);
    expect(findRate('anthropic/claude-haiku-4.5')?.output).toBe(5);
    expect(findRate('anthropic/claude-fable-5.1')?.cacheRead).toBe(0.25);
  });

  it('does not price an unlisted sibling off a shorter row', () => {
    // No bare `gpt-5` row exists, so a 5.x id without its own row is unknown —
    // `gpt-5.6-luna` reaches its row because it has one, not because of a
    // generic. `gpt-5.4-pro` / `-nano` DO contain a priced prefix and are
    // excluded by name; `claude-opus-4-1` (retired) keeps the legacy row.
    expect(findRate('gpt-5.6-luna')?.prefix).toBe('gpt-5.6-luna');
    expect(findRate('gpt-5.6')).toBeUndefined();
    expect(findRate('gpt-5.4-pro')).toBeUndefined();
    expect(findRate('gpt-5.4-nano')).toBeUndefined();
    expect(findRate('gpt-5.4-2026-09-01')?.prefix).toBe('gpt-5.4');
    expect(findRate('claude-opus-4-1')?.prefix).toBe('claude-opus-4');
    expect(findRate('claude-sonnet-5')?.prefix).not.toBe('claude-sonnet-4');
    expect(findRate('claude-opus-5')?.prefix).not.toBe('claude-opus-4');
  });

  // Anthropic pricing page, re-verified 2026-09-28: Opus 5.5 $4/$20, cache
  // reads $0.20, 5m writes $5; Mythos 5.1 and Mythos 5 $10/$50 with 5m writes
  // $12.50; Mythos 5.1 reads at 0.025x ($0.25), Mythos 5 at 0.1x ($1).
  it('prices Opus 5.5 and Mythos 5.1 / 5 at their documented rates', () => {
    const CASES: ReadonlyArray<{
      id: string;
      prefix: string;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }> = [
      {
        id: 'claude-opus-5-5',
        prefix: 'claude-opus-5-5',
        input: 4,
        output: 20,
        cacheRead: 0.2,
        cacheWrite: 5,
      },
      {
        id: 'claude-mythos-5-1',
        prefix: 'claude-mythos-5-1',
        input: 10,
        output: 50,
        cacheRead: 0.25,
        cacheWrite: 12.5,
      },
      {
        id: 'claude-mythos-5',
        prefix: 'claude-mythos-5',
        input: 10,
        output: 50,
        cacheRead: 1,
        cacheWrite: 12.5,
      },
    ];
    for (const c of CASES) {
      const rate = findRate(c.id);
      expect(rate?.prefix, `id: ${c.id}`).toBe(c.prefix);
      expect(rate?.input, `id: ${c.id} input`).toBe(c.input);
      expect(rate?.output, `id: ${c.id} output`).toBe(c.output);
      expect(rate?.cacheRead, `id: ${c.id} cacheRead`).toBeCloseTo(c.cacheRead, 12);
      expect(rate?.cacheWrite, `id: ${c.id} cacheWrite`).toBeCloseTo(c.cacheWrite, 12);
    }
    // Opus 5.5 must not fall through to the Opus 5 row ($5/$25).
    expect(
      estimateCost('claude-opus-5-5', { inputTokens: 1_000_000, outputTokens: 1_000_000 }).costUsd,
    ).toBeCloseTo(24, 12);
    // Routed ids match the same rows.
    expect(findRate('anthropic/claude-opus-5-5')?.prefix).toBe('claude-opus-5-5');
    expect(findRate('anthropic/claude-mythos-5-1')?.prefix).toBe('claude-mythos-5-1');
    // OpenRouter's dotted id prices at the Opus 5.5 rate, not Opus 5.
    expect(findRate('anthropic/claude-opus-5.5')?.input).toBe(4);
  });

  it('bills Fable 5.1 cache reads at a quarter of Fable 5', () => {
    const read = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 };
    expect(estimateCost('claude-fable-5-1', read).costUsd).toBeCloseTo(0.25, 12);
    expect(estimateCost('claude-fable-5', read).costUsd).toBeCloseTo(1.0, 12);
  });

  it('keeps the Anthropic cache multipliers on every new row', () => {
    // 5m cache write = 1.25x input; cache read = 0.1x input (Fable 5.1 aside).
    for (const id of [
      'claude-fable-5',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-opus-4-5',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
    ]) {
      const rate = findRate(id);
      expect(rate, `id: ${id}`).toBeDefined();
      if (!rate) continue;
      expect(rate.cacheWrite, `id: ${id} cacheWrite`).toBeCloseTo(rate.input * 1.25, 12);
      expect(rate.cacheRead, `id: ${id} cacheRead`).toBeCloseTo(rate.input * 0.1, 12);
    }
  });

  it('bills cached input at a tenth of input on current OpenAI and Gemini rows', () => {
    for (const id of [
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.3-codex',
      'gemini-3.8-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-pro-preview',
      'gemini-3.1-flash-lite',
      'gemini-3-flash-preview',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
    ]) {
      const rate = findRate(id);
      expect(rate, `id: ${id}`).toBeDefined();
      if (!rate) continue;
      expect(rate.cacheRead, `id: ${id} cacheRead`).toBeCloseTo(rate.input * 0.1, 12);
      expect(rate.cacheWrite, `id: ${id} cacheWrite`).toBe(0);
    }
  });

  it('reprices a whole Haiku 5.5 request once its prompt is over 100,000 tokens', () => {
    // pricing page (2026-12-05): $0.10/$0.50 up to 100K prompt tokens,
    // $0.50/$2.50 over it; cache reads and writes count toward the prompt.
    const at = estimateCost('claude-haiku-5-5', { inputTokens: 100_000, outputTokens: 1_000_000 });
    expect(at.costUsd).toBeCloseTo(0.1 * 0.1 + 0.5, 12);
    const over = estimateCost('claude-haiku-5-5', {
      inputTokens: 90_000,
      cacheReadTokens: 20_000,
      outputTokens: 1_000_000,
    });
    expect(over.costUsd).toBeCloseTo(0.09 * 0.5 + 0.02 * 0.05 + 2.5, 12);
  });

  it('no longer carries the retired gpt-3.5-turbo row', () => {
    expect(findRate('gpt-3.5-turbo')).toBeUndefined();
  });
});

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

// Plan decision-provider-jev §14 "Cost" (C4): a Jev call is input tokens ×
// $0.042 per million, output free — priced by the same `estimateCost` every
// LLM provider uses, so decision usage lands on the one accounting path.
describe('estimateCost — TypeSafe Jev', () => {
  it('prices input at $0.042/M and output at zero, for the alias and a pinned version', () => {
    for (const model of ['jev-latest', 'jev-1.13.0']) {
      const { costUsd, basis } = estimateCost(model, {
        inputTokens: 1_234_567,
        outputTokens: 999_999,
      });
      expect(basis, model).toBe('priced');
      expect(costUsd, model).toBeCloseTo((1_234_567 * 0.042) / 1_000_000, 12);
    }
  });

  it('bills nothing for output alone', () => {
    expect(estimateCost('jev-latest', { inputTokens: 0, outputTokens: 50_000 })).toEqual({
      costUsd: 0,
      basis: 'priced',
    });
  });
});
