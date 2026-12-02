import { type GroundTruthCheck, parseChecks } from '@ethosagent/safety-groundtruth';
import { runInCheckerSandbox } from './sandbox-run';
import {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  failResult,
  passResult,
} from './types';

function posixPath(path: string): string {
  if (path.startsWith('/')) {
    return `/workspace${path}`;
  }
  return `/workspace/${path}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function probeArgv(check: GroundTruthCheck): string[] {
  switch (check.verb) {
    case 'file_exists':
      return ['sh', '-c', `test -f ${shellQuote(posixPath(check.path))}`];
    case 'file_min_bytes': {
      const p = shellQuote(posixPath(check.path));
      return ['sh', '-c', `test -f ${p} && test "$(wc -c < ${p} | tr -d ' ')" -ge ${check.bytes}`];
    }
    case 'file_contains': {
      const p = shellQuote(posixPath(check.path));
      const sub = shellQuote(check.substring);
      return ['sh', '-c', `grep -Fq -- ${sub} ${p}`];
    }
    case 'run': {
      const inner = check.command.replace(/'/g, `'\\''`);
      return ['sh', '-c', `cd /workspace && ${inner}; ec=$?; test $ec -eq ${check.exitCode}`];
    }
  }
}

function describeCheck(check: GroundTruthCheck): string {
  switch (check.verb) {
    case 'file_exists':
      return `file_exists ${check.path}`;
    case 'file_min_bytes':
      return `file_min_bytes ${check.path} ${check.bytes}`;
    case 'file_contains':
      return `file_contains ${check.path} ${check.substring}`;
    case 'run':
      return `run ${check.command} exit ${check.exitCode}`;
  }
}

export async function runFilesChecker(
  spec: CheckerSpec,
  ctx: CheckerContext,
): Promise<CheckerResult> {
  const criteria = spec.run ?? '';
  const { checks, invalid } = parseChecks(criteria);

  if (invalid.length > 0) {
    return failResult(`invalid check line: ${invalid[0]}`);
  }

  if (checks.length === 0) {
    return failResult('files checker has no check lines');
  }

  const timeoutMs = (spec.timeoutSec ?? 120) * 1000;
  const scores: number[] = [];

  for (const check of checks) {
    const result = await runInCheckerSandbox(ctx, probeArgv(check), timeoutMs);
    if (result.infra) {
      return failResult(result.stderr || 'checker sandbox unavailable', { infra: true });
    }
    if (result.timedOut) {
      return failResult(`check timed out: ${describeCheck(check)}`);
    }
    if (result.exitCode !== 0) {
      return failResult(`check failed: ${describeCheck(check)}`);
    }
    scores.push(1);
  }

  const score = scores.reduce((a, b) => a + b, 0) / scores.length;
  return passResult(score, 'all file checks passed');
}
