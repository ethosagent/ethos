import type { AtroposUsage } from './types';

export function addUsage(
  acc: AtroposUsage | null,
  e: { inputTokens: number; outputTokens: number; estimatedCostUsd: number },
): AtroposUsage {
  const base = acc ?? { input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0 };
  return {
    input_tokens: base.input_tokens + e.inputTokens,
    output_tokens: base.output_tokens + e.outputTokens,
    estimated_cost_usd: base.estimated_cost_usd + e.estimatedCostUsd,
  };
}
