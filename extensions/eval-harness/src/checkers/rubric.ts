import { llmJudgeScore } from '../scorers';
import type { EvalExpected } from '../types';
import {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  failResult,
  passResult,
} from './types';

export function resolveRubricJudge(
  ctx: CheckerContext,
): CheckerResult | { judge: NonNullable<CheckerContext['judge']> } {
  if (ctx.judge === undefined) {
    // A missing judge is a configuration problem, not the agent's failure:
    // infra keeps it out of the scored denominator (D10).
    return failResult('rubric checker requires a judge provider (none configured)', {
      infra: true,
    });
  }
  if (ctx.judge.model === ctx.agentModel) {
    return failResult('judge must differ from the agent model', { score: 0, infra: false });
  }
  return { judge: ctx.judge };
}

export async function runRubricChecker(
  spec: CheckerSpec,
  ctx: CheckerContext,
): Promise<CheckerResult> {
  const criteria = spec.run?.trim() ?? '';
  if (criteria.length === 0) {
    return failResult('rubric checker requires criteria in run');
  }

  const resolved = resolveRubricJudge(ctx);
  if ('pass' in resolved) {
    return resolved;
  }

  const expected: EvalExpected = { id: 'rubric', expected: criteria, match: 'llm' };
  const judged = await llmJudgeScore(resolved.judge, ctx.finalText, expected);
  if (judged.score >= 1) {
    return passResult(1, 'rubric satisfied', judged.graderCostUsd);
  }
  return failResult('rubric not satisfied', { score: 0, graderCostUsd: judged.graderCostUsd });
}
