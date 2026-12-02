import { runInCheckerSandbox } from './sandbox-run';
import {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  failResult,
  passResult,
} from './types';

function workspaceContainerPath(rel: string): string {
  const trimmed = rel.replace(/^\//, '');
  return `/workspace/${trimmed}`;
}

function safeWorkspaceRel(path: string): string | null {
  const norm = path.replace(/^\//, '');
  if (norm.length === 0) return null;
  const segments = norm.split('/');
  if (segments.some((s) => s === '..')) return null;
  return norm;
}

type ParsedState =
  | { kind: 'json'; path: string; expected: string }
  | { kind: 'sqlite'; dbPath: string; query: string; expected: string };

function parseStateRun(run: string): ParsedState | { error: string } {
  const lines = run.split('\n');
  const head = lines[0]?.trim() ?? '';
  if (head.startsWith('json:')) {
    const path = head.slice('json:'.length).trim();
    const rel = safeWorkspaceRel(path);
    if (rel === null) {
      return { error: 'json: requires a safe workspace-relative path' };
    }
    const expected = lines.slice(1).join('\n');
    if (expected.length === 0) {
      return { error: 'json: requires expected content after the path line' };
    }
    return { kind: 'json', path: rel, expected };
  }
  if (head.startsWith('sqlite:')) {
    const dbTail = head.slice('sqlite:'.length).trim();
    const dbRel = dbTail.length > 0 ? safeWorkspaceRel(dbTail) : 'state.sqlite';
    if (dbRel === null) {
      return { error: 'sqlite: database path is not safe' };
    }
    const query = lines[1]?.trim() ?? '';
    if (query.length === 0) {
      return { error: 'sqlite: requires a query on the second line' };
    }
    const expected = lines.slice(2).join('\n');
    if (expected.length === 0) {
      return { error: 'sqlite: requires expected query output' };
    }
    return {
      kind: 'sqlite',
      dbPath: workspaceContainerPath(dbRel),
      query,
      expected,
    };
  }
  return { error: 'state checker run must start with json: or sqlite:' };
}

export async function runStateChecker(
  spec: CheckerSpec,
  ctx: CheckerContext,
): Promise<CheckerResult> {
  const run = spec.run ?? '';
  const parsed = parseStateRun(run);
  if ('error' in parsed) {
    return failResult(parsed.error);
  }

  const timeoutMs = (spec.timeoutSec ?? 120) * 1000;

  if (parsed.kind === 'json') {
    const containerPath = workspaceContainerPath(parsed.path);
    const result = await runInCheckerSandbox(ctx, ['cat', containerPath], timeoutMs);
    if (result.infra) {
      return failResult(result.stderr || 'checker sandbox unavailable', { infra: true });
    }
    if (result.timedOut) {
      return failResult('state json check timed out');
    }
    if (result.exitCode !== 0) {
      return failResult(`json state missing or unreadable: ${parsed.path}`);
    }
    if (result.stdout !== parsed.expected) {
      return failResult(`json state mismatch for ${parsed.path}`);
    }
    return passResult(1, `json state matched ${parsed.path}`);
  }

  const result = await runInCheckerSandbox(
    ctx,
    ['sqlite3', parsed.dbPath, parsed.query],
    timeoutMs,
  );
  if (result.infra) {
    return failResult(result.stderr || 'checker sandbox unavailable', { infra: true });
  }
  if (result.timedOut) {
    return failResult('state sqlite check timed out');
  }
  if (result.exitCode !== 0) {
    return failResult(`sqlite check failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
  }
  if (result.stdout.trimEnd() !== parsed.expected.trimEnd()) {
    return failResult('sqlite query output did not match expected');
  }
  return passResult(1, 'sqlite state check passed');
}
