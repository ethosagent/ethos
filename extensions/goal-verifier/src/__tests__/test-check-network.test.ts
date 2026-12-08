import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../canonical';
import { classifyTier } from '../tier';
import { run, spec, testCheck } from './spec-fixtures';
import {
  baselined,
  JUNIT_OK,
  runResult,
  sandbox,
  TEST,
  useVerifierHarness,
  verifyOnce,
  spec as vspec,
} from './verifier-fixtures';

describe('a test check may declare network', () => {
  it('spec parse accepts egress and none, and refuses a bad value', () => {
    const ok = run(spec([testCheck({ network: 'egress' })]));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.spec.checks[0]).toMatchObject({ network: 'egress' });

    const none = run(spec([testCheck({ network: 'none' })]));
    expect(none.ok).toBe(true);

    const bad = run(spec([testCheck({ network: 'bridge' })]));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues.map((i) => i.path)).toContain('checks[0].network');
  });

  it('a test check without network stays without it, so the lock hash is unchanged', () => {
    const r = run(spec([testCheck()]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const check = r.spec.checks[0];
    expect(check && 'network' in check).toBe(false);
    // Pins the canonical bytes of a normalized network-less test check: an existing lock's spec
    // hashes the same as before the field existed.
    expect(canonicalJson(check)).toBe(
      '{"baseline":"fail_to_pass","description":"unit tests","id":"t1","kind":"test","lockFiles":["src/a.test.ts"],"minPassed":1,"report":"junit","run":"pnpm vitest run","timeoutSec":120}',
    );
  });

  const t = (over: Partial<Extract<ExecutableCheck, { kind: 'test' }>> = {}): ExecutableCheck => ({
    ...TEST,
    ...over,
  });
  const wrap = (c: ExecutableCheck) => ({
    version: 1 as const,
    checks: [c],
    rubric: [],
    threshold: 0.8,
  });

  it('tier is T1 for test with egress and T0 without network', () => {
    expect(classifyTier(wrap(t({ network: 'egress' })))).toBe('T1');
    expect(classifyTier(wrap(t()))).toBe('T0');
    expect(classifyTier(wrap(t({ network: 'none' })))).toBe('T0');
  });

  describe('check-run', () => {
    useVerifierHarness();

    it.each([
      ['egress', 'bridge'],
      ['none', 'none'],
      [undefined, 'none'],
    ] as const)('network %s runs with %s', async (network, expected) => {
      sandbox.results.set('t1', runResult({ stdout: JUNIT_OK }));
      const goal = await baselined(vspec([t(network ? { network } : {})]));
      await verifyOnce(goal);
      expect(sandbox.plans.at(-1)?.network).toBe(expected);
    });
  });
});
