import { runInCheckerSandbox } from './sandbox-run';
import {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  failResult,
  passResult,
} from './types';

function parseStateRun(run: string): { kind: 'json' | 'sqlite'; body: string } | null {
  const trimmed = run.trim();
  if (trimmed.startsWith('json:')) {
    return { kind: 'json', body: trimmed.slice('json:'.length).trim() };
  }
  if (trimmed.startsWith('sqlite:')) {
    return { kind: 'sqlite', body: trimmed.slice('sqlite:'.length).trim() };
  }
  return null;
}

export async function runStateChecker(
  spec: CheckerSpec,
  ctx: CheckerContext,
): Promise<CheckerResult> {
  const run = spec.run?.trim() ?? '';
  const parsed = parseStateRun(run);
  if (parsed === null) {
    return failResult('state checker run must start with json: or sqlite:');
  }

  const timeoutMs = (spec.timeoutSec ?? 120) * 1000;

  if (parsed.kind === 'json') {
    const rel = parsed.body;
    if (rel.length === 0) {
      return failResult('json: requires a workspace-relative path');
    }
    const cmd = [
      'sh',
      '-c',
      `test -f ${rel.startsWith('/') ? `/workspace${rel}` : `/workspace/${rel}`} && ` +
        `test -f /checker/expected/${rel.replace(/^\//, '')} && ` +
        `cmp -s /workspace/${rel.replace(/^\//, '')} /checker/expected/${rel.replace(/^\//, '')}`,
    ];
    const result = await runInCheckerSandbox(ctx, cmd, timeoutMs);
    if (result.infra) {
      return failResult(result.stderr || 'checker sandbox unavailable', { infra: true });
    }
    if (result.timedOut) {
      return failResult('state json check timed out');
    }
    if (result.exitCode !== 0) {
      return failResult(`json state mismatch for ${rel}`);
    }
    return passResult(1, `json state matched ${rel}`);
  }

  const query = parsed.body;
  if (query.length === 0) {
    return failResult('sqlite: requires a query');
  }
  const cmd = ['sh', '-c', `sqlite3 /workspace/state.sqlite ${JSON.stringify(query)}`];
  const result = await runInCheckerSandbox(ctx, cmd, timeoutMs);
  if (result.infra) {
    return failResult(result.stderr || 'checker sandbox unavailable', { infra: true });
  }
  if (result.timedOut) {
    return failResult('state sqlite check timed out');
  }
  if (result.exitCode !== 0) {
    return failResult(`sqlite check failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
  }
  return passResult(1, 'sqlite state check passed');
}
