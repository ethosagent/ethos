import { z } from 'zod';
import { containsScorer, exactMatchScorer, regexScorer } from '../scorers';
import type { EvalExpected } from '../types';
import {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  failResult,
  passResult,
} from './types';

export const AnswerRunSchema = z
  .object({
    match: z.enum(['exact', 'contains', 'regex']),
    expected: z.string(),
  })
  .strict();

export async function runAnswerChecker(
  spec: CheckerSpec,
  ctx: CheckerContext,
): Promise<CheckerResult> {
  const raw = spec.run ?? '';
  let parsed: z.infer<typeof AnswerRunSchema>;
  try {
    const json: unknown = JSON.parse(raw);
    const out = AnswerRunSchema.safeParse(json);
    if (!out.success) {
      return failResult(`invalid answer checker run: ${out.error.message}`);
    }
    parsed = out.data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failResult(`invalid answer checker JSON: ${message}`);
  }

  const expected: EvalExpected = {
    id: 'checker',
    expected: parsed.expected,
    match: parsed.match,
  };

  let score = 0;
  if (parsed.match === 'exact') {
    score = await exactMatchScorer(ctx.finalText, expected);
  } else if (parsed.match === 'contains') {
    score = await containsScorer(ctx.finalText, expected);
  } else {
    score = await regexScorer(ctx.finalText, expected);
  }

  if (score >= 1) {
    return passResult(1, 'answer matched');
  }
  return failResult('answer did not match', { score: 0 });
}
