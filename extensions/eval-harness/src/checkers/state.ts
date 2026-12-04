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

function parseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

/** Structural equality over parsed JSON: object key order is ignored, array order is not. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aEntries = Object.entries(a);
  const bMap = new Map<string, unknown>(Object.entries(b));
  if (aEntries.length !== bMap.size) return false;
  return aEntries.every(([key, value]) => bMap.has(key) && jsonEqual(value, bMap.get(key)));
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
    const expected = parseJson(parsed.expected);
    if (!expected.ok) {
      return failResult(`json: expected content is not valid JSON for ${parsed.path}`);
    }
    const actual = parseJson(result.stdout);
    if (!actual.ok) {
      return failResult(`json state is not valid JSON: ${parsed.path}`);
    }
    if (!jsonEqual(actual.value, expected.value)) {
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
