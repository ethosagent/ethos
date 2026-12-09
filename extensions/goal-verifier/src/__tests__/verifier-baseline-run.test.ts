// fail_to_pass is enforced: `captureBaseline` runs each check that is strong only through its baseline on the
// pre-change workspace (attempt 0), and `verifyLocked` labels it strong only when that run failed
// (`checkStrength`'s `failedAtBaseline`, spec.ts; `runBaselineChecks`, verifier.ts).
import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { CheckRunPlan } from '../sandbox';
import {
  baselined,
  runResult,
  sandbox,
  spec,
  TEST,
  useVerifierHarness,
  verifier,
  verifyOnce,
} from './verifier-fixtures';

const F2P: ExecutableCheck = {
  id: 'ci',
  kind: 'test',
  description: 'install and run the CI checks',
  baseline: 'fail_to_pass',
  run: 'npm ci && npm test',
  lockFiles: ['a.test.ts'],
  report: 'exit_code',
};

/** Exit 1 on the pre-change workspace (attempt 0) when `failsFirst`, exit 0 at every verify. */
const answer = (failsFirst: boolean) => async (p: CheckRunPlan) =>
  runResult({ exitCode: p.attemptN === 0 && failsFirst ? 1 : 0 });

const strengthOf = (r: { perCriterion: Array<{ id: string; strength?: string }> }) =>
  r.perCriterion.find((c) => c.id === 'ci')?.strength;

describe('fail_to_pass baseline run', () => {
  useVerifierHarness();

  it('a check that failed before the change is strong at verify', async () => {
    sandbox.results.set('ci', answer(true));
    const goal = await baselined(spec([F2P]));
    expect(sandbox.plans.map((p) => p.attemptN)).toEqual([0]);
    expect(sandbox.plans[0]?.lockedFiles.map((f) => f.path)).toEqual(['a.test.ts']);
    const r = await verifyOnce(goal);
    expect(strengthOf(r)).toBe('strong');
    expect(r.flags).not.toContain('weak_spec');
    expect(r.decision).toBe('converged');
    expect(r.level).toBe('verified');
  });

  it('a check that already passed before the change is weak: weak_spec, unverified', async () => {
    sandbox.results.set('ci', answer(false));
    const goal = await baselined(spec([F2P]));
    const r = await verifyOnce(goal);
    expect(strengthOf(r)).toBe('weak');
    expect(r.flags).toContain('weak_spec');
    expect(r.level).toBe('unverified');
  });

  it('a baseline that could not run (no sandbox) proves nothing: weak', async () => {
    sandbox.results.set('ci', answer(true));
    sandbox.available = false;
    const goal = await baselined(spec([F2P]));
    sandbox.available = true;
    expect(sandbox.plans).toHaveLength(0);
    const r = await verifyOnce(goal);
    expect(strengthOf(r)).toBe('weak');
    expect(r.flags).toContain('weak_spec');
  });

  it('a JUnit test check is strong on its own and is not run before the change', async () => {
    const goal = await baselined(spec([TEST]));
    expect(sandbox.plans).toHaveLength(0);
    await verifyOnce(goal);
    expect(sandbox.plans.map((p) => p.attemptN)).toEqual([1]);
  });

  it('the baseline runs once: a second capture does not run the check again', async () => {
    sandbox.results.set('ci', answer(true));
    const goal = await baselined(spec([F2P]));
    await verifier.captureBaseline(goal);
    expect(sandbox.plans.map((p) => p.attemptN)).toEqual([0]);
  });
});
