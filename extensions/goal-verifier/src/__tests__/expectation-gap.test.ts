import type { ExecutableCheck, Matcher } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { evaluateMatcher } from '../matcher';
import {
  baselined,
  runResult,
  sandbox,
  spec,
  useVerifierHarness,
  verifyOnce,
} from './verifier-fixtures';

// A failed expectation must name WHAT was expected, or the coder that receives the gap cannot fix it.
// Enforced by `evaluateMatcher` (matcher.ts) and its callers in check-run.ts `runCommand`.

const detail = (m: Matcher, text: string) => evaluateMatcher(m, text, { subject: 'stdout' }).detail;

describe('matcher failure messages name the expectation', () => {
  it('contains', () => {
    expect(detail({ op: 'contains', value: '# fail 0' }, 'ℹ fail 0')).toBe(
      'stdout must contain "# fail 0" but does not',
    );
  });

  it('not_contains', () => {
    expect(detail({ op: 'not_contains', value: 'ERROR' }, 'an ERROR happened')).toBe(
      'stdout must not contain "ERROR" but does',
    );
  });

  it('equals, with and without trim', () => {
    expect(detail({ op: 'equals', value: 'a' }, 'b')).toBe('stdout must equal "a" but does not');
    expect(detail({ op: 'equals', value: 'a', trim: true }, 'b')).toBe(
      'stdout must equal "a" (trimmed) but does not',
    );
  });

  it('regex', () => {
    expect(detail({ op: 'regex', pattern: '^ok$', flags: 'm' }, 'nope')).toBe(
      'stdout must match regex "/^ok$/m" but does not',
    );
  });

  it('defaults the subject to output', () => {
    expect(evaluateMatcher({ op: 'contains', value: 'x' }, 'y').detail).toBe(
      'output must contain "x" but does not',
    );
  });

  it('clips a long expected value and keeps it on one line', () => {
    const d = detail({ op: 'contains', value: `line1\nline2${'z'.repeat(500)}` }, '');
    expect(d).not.toContain('\n');
    expect(d).toContain('line1\\nline2');
    expect(d.length).toBeLessThan(300);
    expect(d).toContain('..."');
  });
});

describe('a failed command check gap names the expectation', () => {
  useVerifierHarness();

  const cmd = (over: Partial<Extract<ExecutableCheck, { kind: 'command' }>>) =>
    ({
      id: 'c1',
      kind: 'command',
      description: 'tests pass',
      run: 'node --test',
      ...over,
    }) as ExecutableCheck;

  const gapFor = async (check: ExecutableCheck, result: Partial<ReturnType<typeof runResult>>) => {
    sandbox.results.set('c1', runResult(result));
    const goal = await baselined(spec([check]));
    const r = await verifyOnce(goal);
    expect(r.perCriterion[0]?.status).toBe('fail');
    return r.perCriterion[0]?.gap ?? '';
  };

  it('stdout contains: the spec-reporter case from the live run', async () => {
    const gap = await gapFor(cmd({ stdout: { op: 'contains', value: '# fail 0' } }), {
      stdout: 'ℹ fail 0',
    });
    expect(gap).toContain('stdout must contain "# fail 0" but does not');
    expect(gap).toContain('ℹ fail 0');
  });

  it('stdout not_contains', async () => {
    const gap = await gapFor(cmd({ stdout: { op: 'not_contains', value: 'FAILED' } }), {
      stdout: 'FAILED 2',
    });
    expect(gap).toContain('stdout must not contain "FAILED" but does');
  });

  it('stdout equals', async () => {
    const gap = await gapFor(cmd({ stdout: { op: 'equals', value: '42' } }), { stdout: '41' });
    expect(gap).toContain('stdout must equal "42" but does not');
  });

  it('stdout regex', async () => {
    const gap = await gapFor(cmd({ stdout: { op: 'regex', pattern: 'fail 0$' } }), {
      stdout: 'fail 3',
    });
    expect(gap).toContain('stdout must match regex "/fail 0$/" but does not');
  });

  it('stderr contains', async () => {
    const gap = await gapFor(cmd({ stderr: { op: 'contains', value: 'warned' } }), {
      stderr: 'quiet',
    });
    expect(gap).toContain('stderr must contain "warned" but does not');
  });

  it('exit code', async () => {
    const gap = await gapFor(cmd({}), { exitCode: 1 });
    expect(gap).toContain('exit code must be 0 but was 1');
  });
});
