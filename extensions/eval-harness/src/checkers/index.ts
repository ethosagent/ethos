import { runAnswerChecker } from './answer';
import { runCommandChecker } from './command';
import { runFilesChecker } from './files';
import { runRubricChecker } from './rubric';
import { runStateChecker } from './state';
import { runToolChecker } from './tool';
import { type CheckerContext, type CheckerResult, type CheckerSpec, failResult } from './types';

export { resolveRubricJudge } from './rubric';
export type { CheckerContext, CheckerResult, CheckerSpec } from './types';

async function runLeafChecker(spec: CheckerSpec, ctx: CheckerContext): Promise<CheckerResult> {
  const kind = spec.kind;
  if (kind === undefined) {
    return failResult('checker requires kind or non-empty all');
  }
  switch (kind) {
    case 'answer':
      return runAnswerChecker(spec, ctx);
    case 'tool':
      return runToolChecker(spec, ctx);
    case 'rubric':
      return runRubricChecker(spec, ctx);
    case 'files':
      return runFilesChecker(spec, ctx);
    case 'command':
      return runCommandChecker(spec, ctx);
    case 'state':
      return runStateChecker(spec, ctx);
    case 'external':
      return failResult('checker kind external is graded by the public suite harness');
    default:
      return failResult(`unknown checker kind: ${String(kind)}`);
  }
}

export async function runChecker(spec: CheckerSpec, ctx: CheckerContext): Promise<CheckerResult> {
  if (spec.all !== undefined && spec.all.length > 0) {
    const results: CheckerResult[] = [];
    for (const child of spec.all) {
      results.push(await runChecker(child, ctx));
    }
    const pass = results.every((r) => r.pass);
    const score = results.reduce((sum, r) => sum + r.score, 0) / results.length;
    const graderCostUsd = results.reduce((sum, r) => sum + r.graderCostUsd, 0);
    const infra = results.some((r) => r.infra);
    const detail = results.map((r, i) => `[${i}] ${r.detail}`).join('; ');
    return { pass, score, detail, graderCostUsd, infra };
  }

  return runLeafChecker(spec, ctx);
}
