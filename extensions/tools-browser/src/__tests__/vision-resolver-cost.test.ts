// I-27 — the vision fallback prices through @ethosagent/pricing (the one rate
// table), not through hard-coded per-token constants.

import { estimateCost } from '@ethosagent/pricing';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: async () => ({
        content: [{ type: 'text', text: '{"x":1,"y":2}' }],
        usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
      }),
    };
  },
}));

vi.mock('openai', () => ({
  default: class {
    chat = {
      completions: {
        create: async () => ({
          choices: [{ message: { content: '{"x":3,"y":4}' } }],
          usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
        }),
      },
    };
  },
}));

import { resolveByVision } from '../vision-resolver';

const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };

describe('resolveByVision — cost comes from the pricing table', () => {
  it('anthropic default model', async () => {
    const out = await resolveByVision('aGk=', 'Submit', undefined, {
      apiKey: 'k',
      provider: 'anthropic',
    });
    const expected = estimateCost('claude-haiku-4-5-20251001', tokens).costUsd;
    expect(expected).toBeGreaterThan(0);
    expect(out?.cost_usd).toBeCloseTo(expected, 9);
  });

  it('anthropic explicit model is priced as that model', async () => {
    const out = await resolveByVision('aGk=', 'Submit', undefined, {
      apiKey: 'k',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
    });
    expect(out?.cost_usd).toBeCloseTo(estimateCost('claude-sonnet-4-6', tokens).costUsd, 9);
  });

  it('openai default model', async () => {
    const out = await resolveByVision('aGk=', 'Submit', undefined, {
      apiKey: 'k',
      provider: 'openai',
    });
    const expected = estimateCost('gpt-4o', tokens).costUsd;
    expect(expected).toBeGreaterThan(0);
    expect(out?.cost_usd).toBeCloseTo(expected, 9);
  });

  it('a custom model missing from the rate table falls back to the default model rate', async () => {
    const out = await resolveByVision('aGk=', 'Submit', undefined, {
      apiKey: 'k',
      provider: 'anthropic',
      model: 'my-private-finetune-v1',
    });
    expect(estimateCost('my-private-finetune-v1', tokens).basis).toBe('unknown');
    expect(out?.cost_usd).toBeCloseTo(estimateCost('claude-haiku-4-5-20251001', tokens).costUsd, 9);
    expect(out?.cost_usd).toBeGreaterThan(0);
  });
});
