import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { checkStrength, normalizeSpec } from '../spec';
import { fileCheck, rows, run, spec, sqlCheck, testCheck } from './spec-fixtures';

describe('validateCheckSpec', () => {
  it.each(rows)('%s', (_name, raw, issuePath) => {
    const r = run(raw);
    if (issuePath === null) {
      expect(r.ok, JSON.stringify(r)).toBe(true);
    } else {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issues.map((i) => i.path)).toContain(issuePath);
    }
  });

  it('normalises defaults', () => {
    const r = run(
      spec([
        testCheck(),
        { id: 'c', description: 'd', kind: 'command', run: 'x' },
        fileCheck({ id: 'f' }),
      ]),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [t, c, f] = r.spec.checks;
    expect(r.spec.threshold).toBe(0.8);
    expect(t).toMatchObject({ timeoutSec: 120, baseline: 'fail_to_pass', minPassed: 1 });
    expect(c).toMatchObject({
      timeoutSec: 120,
      baseline: 'any',
      network: 'none',
      workspace: 'snapshot',
      expectExit: 0,
    });
    expect(f).toMatchObject({ timeoutSec: 120, baseline: 'any' });
  });

  it('does not mutate the input and normalizeSpec is idempotent', () => {
    const raw = spec([testCheck()]);
    const before = JSON.stringify(raw);
    const r = run(raw);
    expect(JSON.stringify(raw)).toBe(before);
    if (r.ok) expect(normalizeSpec(r.spec)).toEqual(r.spec);
  });

  it('reports every issue, not only the first', () => {
    const r = run(spec([fileCheck({ id: 'Bad', timeoutSec: 9999 })]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.length).toBeGreaterThanOrEqual(2);
  });

  it('reports env issues under the JSON path of the offending key', () => {
    const r = run(
      spec([
        fileCheck(),
        fileCheck({ id: 'b' }),
        { id: 'c', description: 'd', kind: 'command', run: 'x', env: { DSN: 'p' } },
      ]),
    );
    expect(r.ok === false && r.issues.map((i) => i.path)).toContain('checks[2].env.DSN');
  });
});

describe('checkStrength', () => {
  const asCheck = (raw: unknown): ExecutableCheck => {
    const r = run(spec([raw]));
    if (!r.ok || !r.spec.checks[0]) throw new Error(`invalid fixture ${JSON.stringify(r)}`);
    return r.spec.checks[0];
  };
  it.each([
    ['junit test is strong', testCheck(), 'strong'],
    ['R9 exit_code test is weak', testCheck({ report: 'exit_code' }), 'weak'],
    [
      'command with matcher is strong',
      {
        id: 'c',
        description: 'd',
        kind: 'command',
        run: 'x',
        stdout: { op: 'contains', value: 'ok' },
      },
      'strong',
    ],
    [
      'command with only exit code is weak',
      { id: 'c', description: 'd', kind: 'command', run: 'x' },
      'weak',
    ],
    [
      'file with matcher is strong',
      fileCheck({ content: { op: 'contains', value: 'a' } }),
      'strong',
    ],
    ['file exists-only is weak', fileCheck(), 'weak'],
    [
      'http with expectStatus is strong',
      {
        id: 'h',
        description: 'd',
        kind: 'http',
        method: 'GET',
        url: 'https://x.com',
        expectStatus: 200,
      },
      'strong',
    ],
    ['sql is strong', sqlCheck(), 'strong'],
  ] as const)('%s', (_n, raw, want) => {
    expect(checkStrength(asCheck(raw))).toBe(want);
  });
});
