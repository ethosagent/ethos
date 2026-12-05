import type { ExecutableCheck, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { approvalWarnings, describeCheck } from '../describe';
import { classifyTier } from '../tier';

const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});
const draft = (s: VerifierSpec) => ({ spec: s, draftedBy: 'agent' as const });
const file: ExecutableCheck = { id: 'f', description: 'd', kind: 'file', path: 'a', exists: true };
const cmd = (
  over: Partial<Extract<ExecutableCheck, { kind: 'command' }>> = {},
): ExecutableCheck => ({ id: 'c', description: 'd', kind: 'command', run: 'node x.js', ...over });
const http = (over: Partial<Extract<ExecutableCheck, { kind: 'http' }>> = {}): ExecutableCheck => ({
  id: 'h',
  description: 'd',
  kind: 'http',
  method: 'GET',
  url: 'https://example.com/health',
  expectStatus: 200,
  ...over,
});
const text = (c: ExecutableCheck) => describeCheck(c).join('\n');

describe('describeCheck shows every field that makes a check T2', () => {
  it('command env keeps the secret reference, never a resolved value', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
    const c = cmd({ env: { TOKEN: '${secrets:PROD_TOKEN}' } });
    expect(classifyTier(spec(c))).toBe('T2');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
    expect(text(c)).toContain('env TOKEN=${secrets:PROD_TOKEN}');
  });

  it('http headers and body', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
    const c = http({
      method: 'POST',
      headers: { Authorization: '${secrets:API}' },
      body: '{"a":1}',
    });
    expect(classifyTier(spec(c))).toBe('T2');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
    expect(text(c)).toContain('header Authorization: ${secrets:API}');
    expect(text(c)).toContain('body {"a":1}');
  });

  it('allowPrivateNetwork', () => {
    const c = http({ allowPrivateNetwork: true });
    expect(classifyTier(spec(c))).toBe('T2');
    expect(text(c)).toContain('private network allowed');
  });

  it('timeoutSec', () => {
    const c = cmd({ timeoutSec: 900 });
    expect(classifyTier(spec(c))).toBe('T2');
    expect(text(c)).toContain('timeout 900s');
  });

  it('sql dsn and query', () => {
    const c: ExecutableCheck = {
      id: 's',
      description: 'd',
      kind: 'sql',
      driver: 'postgres',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
      dsn: '${secrets:DSN}',
      query: 'SELECT 1',
      expect: { op: 'number', cmp: '==', value: 1 },
    };
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
    expect(text(c)).toContain('dsn: ${secrets:DSN}');
    expect(text(c)).toContain('SELECT 1');
  });
});

describe('describeCheck shows the rest of what runs', () => {
  it('command network, workspace, matchers and lock files', () => {
    const c = cmd({
      network: 'egress',
      workspace: 'readonly',
      expectExit: 3,
      stdout: { op: 'contains', value: 'ok' },
      stderr: { op: 'not_contains', value: 'boom' },
      lockFiles: ['a.txt'],
    });
    const t = text(c);
    expect(t).toContain('node x.js');
    expect(t).toContain('exit 3');
    expect(t).toContain('network: egress');
    expect(t).toContain('workspace: readonly');
    expect(t).toContain('stdout contains "ok"');
    expect(t).toContain('stderr does not contain "boom"');
    expect(t).toContain('locks: a.txt');
  });

  it('test requiredTests and file content', () => {
    const t: ExecutableCheck = {
      id: 't',
      description: 'd',
      kind: 'test',
      run: 'pnpm test',
      lockFiles: ['x.test.ts'],
      report: 'junit',
      requiredTests: ['a works'],
    };
    expect(text(t)).toContain('requires: a works');
    const f: ExecutableCheck = {
      ...(file as Extract<ExecutableCheck, { kind: 'file' }>),
      content: { op: 'regex', pattern: 'x+', flags: 'i' },
    };
    expect(text(f)).toContain('content matches /x+/i');
  });
});

describe('describeCheck lines that are not T2 triggers', () => {
  it('minPassed, maxBytes and a short timeout are shown', () => {
    const t: ExecutableCheck = {
      id: 't',
      description: 'd',
      kind: 'test',
      run: 'pnpm test',
      lockFiles: ['x.test.ts'],
      report: 'junit',
      minPassed: 3,
    };
    expect(text(t)).toContain('min passed: 3');
    const f: ExecutableCheck = {
      ...(file as Extract<ExecutableCheck, { kind: 'file' }>),
      maxBytes: 2048,
    };
    expect(text(f)).toContain('max bytes: 2048');
    expect(text(cmd({ timeoutSec: 60 }))).toContain('timeout 60s');
  });
});

describe('approvalWarnings', () => {
  const strong: ExecutableCheck = cmd({ stdout: { op: 'contains', value: 'ok' } });

  it('is empty for a strong, docker-backed spec', () => {
    const s = spec(strong);
    expect(approvalWarnings({ draft: draft(s), dockerAvailable: true })).toEqual([]);
  });

  it('weak_spec when no check is strong', () => {
    const s = spec(file);
    expect(approvalWarnings({ draft: draft(s), dockerAvailable: true })).toEqual(['weak_spec']);
  });

  it('docker_unavailable for a sandboxed kind, but not for http-only specs', () => {
    const s = spec(strong);
    expect(approvalWarnings({ draft: draft(s), dockerAvailable: false })).toEqual([
      'docker_unavailable',
    ]);
    const h = spec(http({ body_match: { op: 'contains', value: 'ok' } }));
    expect(approvalWarnings({ draft: draft(h), dockerAvailable: false })).not.toContain(
      'docker_unavailable',
    );
  });

  it('already_passing:<id> for each check that passes untouched', () => {
    const s = spec(strong);
    expect(
      approvalWarnings({
        draft: draft(s),

        dockerAvailable: true,
        alreadyPassing: ['c'],
      }),
    ).toEqual(['already_passing:c']);
  });

  it('approvalWarnings adds workspace_modified:<n> only when attempts ran', () => {
    const s = spec(strong);
    const base = { draft: draft(s), dockerAvailable: true };
    expect(approvalWarnings(base)).toEqual([]);
    expect(approvalWarnings({ ...base, attemptsRun: 0 })).toEqual([]);
    expect(approvalWarnings({ ...base, attemptsRun: 2 })).toEqual(['workspace_modified:2']);
  });
});
