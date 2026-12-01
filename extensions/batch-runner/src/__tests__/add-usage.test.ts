import { describe, expect, it } from 'vitest';
import { addUsage } from '../index';

const ev = (inputTokens: number, outputTokens: number, estimatedCostUsd: number) => ({
  inputTokens,
  outputTokens,
  estimatedCostUsd,
});

describe('addUsage', () => {
  it('starts from null: the first event becomes the total', () => {
    expect(addUsage(null, ev(10, 5, 0.01))).toEqual({
      input_tokens: 10,
      output_tokens: 5,
      estimated_cost_usd: 0.01,
    });
  });

  it('sums per-call deltas, never overwrites, and does not mutate the accumulator', () => {
    const first = addUsage(null, ev(10, 5, 0.01));
    const second = addUsage(first, ev(1, 2, 0.5));
    expect(second).toEqual({ input_tokens: 11, output_tokens: 7, estimated_cost_usd: 0.51 });
    expect(first.input_tokens).toBe(10);
  });
});
