// With an anchored lock (a non-doc locked file) a dependency change is `deps_changed`, a runner or config change
// `runner_config_changed` (both review, not tamper), and an edited locked file or a non-canonical path is TAMPER
// (`test_infra_changed`); with no locked files it is the informational `infra_changed`, which never parks the
// attempt by itself. `locked_tests_unseen` names a locked test file the junit report ran no case of.
// Enforcer: `infraFlags` and `lockedTestsUnseen` in ../infra-flags, called by `verifyLocked` in ../verifier.

import { describe, expect, it } from 'vitest';
import { serializeListing } from '../manifest-listing';
import {
  baselined,
  type FakeSandbox,
  JUNIT_OK,
  lockedGoal,
  runResult,
  STRONG,
  sandbox,
  spec,
  TEST,
  useVerifierHarness,
  verifier,
  verifyOnce,
} from './verifier-fixtures';

const fake = () => sandbox as FakeSandbox;
const pkg = (extra: Record<string, unknown> = {}, scripts: unknown = { test: 'vitest run' }) =>
  JSON.stringify({ name: 'x', scripts, ...extra });

describe('infra_changed vs test_infra_changed', () => {
  useVerifierHarness();

  it('greenfield: a worker that adds package.json and package-lock.json converges with infra_changed', async () => {
    const entry = (path: string) => ({
      path,
      type: 'f' as const,
      mode: '644',
      size: '1',
      digest: 'd',
    });
    const base = { sha256: 'm0', gitHead: null, listing: serializeListing([entry('x')]) };
    const after = {
      sha256: 'm1',
      gitHead: null,
      listing: serializeListing([entry('x'), entry('package.json'), entry('package-lock.json')]),
    };
    sandbox.manifests = [base, after, after];
    fake().files.set('package.json', pkg({ dependencies: { left: '1.0.0' } }));
    sandbox.diffResult = {
      text: '',
      changedPaths: ['package.json', 'package-lock.json'],
      truncated: false,
    };
    const goal = await baselined(spec([STRONG]));
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('infra_changed');
    expect(r.flags ?? []).not.toContain('test_infra_changed');
    expect(r.decision, r.reviewReason).toBe('converged');
  });

  it('no-lock spec: a dependency bump in an existing package.json is infra_changed', async () => {
    sandbox.manifests = [
      {
        sha256: 'm1',
        gitHead: null,
        listing: serializeListing([
          { path: 'package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
        ]),
      },
    ];
    fake().files.set('package.json', pkg());
    const goal = await baselined(spec([STRONG]));
    fake().files.set('package.json', pkg({ dependencies: { left: '2.0.0' } }));
    sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('infra_changed');
    expect(r.flags ?? []).not.toContain('test_infra_changed');
    expect(r.decision).toBe('converged');
  });

  const addDependency = () => {
    sandbox.manifests = [
      {
        sha256: 'm1',
        gitHead: null,
        listing: serializeListing([
          { path: 'package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
        ]),
      },
    ];
    fake().files.set('package.json', pkg());
  };
  const bump = () => {
    fake().files.set('package.json', pkg({ dependencies: { left: '2.0.0' } }));
    sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
  };

  it('a lock that stages only README.md plus a dependency add is infra_changed, not tamper', async () => {
    addDependency();
    const goal = await baselined(spec([STRONG]), { lockedPaths: ['README.md'] });
    bump();
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('infra_changed');
    expect(r.flags ?? []).not.toContain('test_infra_changed');
    expect(r.decision).toBe('converged');
  });

  it('an anchored lock plus a dependency bump is deps_changed (review), not tamper', async () => {
    addDependency();
    const goal = await baselined(spec([STRONG]), { lockedPaths: ['tests/a.test.ts'] });
    bump();
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('deps_changed');
    expect(r.flags ?? []).not.toContain('test_infra_changed');
    expect(r.decision).toBe('review');
    expect(r.reviewReason).toBe('deps_changed: package.json changed: package.json (dependencies)');
  });

  it('an anchored lock plus a lockfile edit is deps_changed; an edited locked file stays test_infra_changed', async () => {
    sandbox.diffResult = { text: '', changedPaths: ['pnpm-lock.yaml'], truncated: false };
    const goal = await baselined(spec([STRONG]), { lockedPaths: ['tests/a.test.ts'] });
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('deps_changed');
    expect(r.flags ?? []).not.toContain('test_infra_changed');
    sandbox.diffResult = {
      text: '',
      changedPaths: ['tests/a.test.ts', 'pnpm-lock.yaml'],
      truncated: false,
    };
    const t = await verifyOnce(goal, { attemptN: 2 });
    expect(t.flags).toEqual(expect.arrayContaining(['test_infra_changed', 'deps_changed']));
    expect(t.reviewReason).toMatch(
      /^test_infra_changed: .*locked file changed: tests\/a\.test\.ts/,
    );
  });

  describe('locked_tests_unseen', () => {
    const junit = (files: string[]) =>
      `<testsuites>${files.map((f) => `<testsuite name="${f}"><testcase name="t" classname="${f}"/></testsuite>`).join('')}</testsuites>`;
    const twoTests = { ...TEST, lockFiles: ['a.test.ts', 'b.test.ts'] };

    it('a locked test file the report attributes no case to raises the flag and is named', async () => {
      sandbox.results.set('t1', runResult({ junit: junit(['a.test.ts']) }));
      sandbox.diffResult = { text: '', changedPaths: ['vitest.config.ts'], truncated: false };
      const goal = await baselined(spec([twoTests]), { lockedPaths: ['a.test.ts', 'b.test.ts'] });
      const r = await verifyOnce(goal);
      expect(r.flags).toEqual(
        expect.arrayContaining(['runner_config_changed', 'locked_tests_unseen']),
      );
      expect(r.reviewReason).toContain('locked tests unseen: b.test.ts');
      expect(r.reviewReason).not.toContain('attribution unknown');
    });

    it('every locked test seen: no flag', async () => {
      sandbox.results.set('t1', runResult({ junit: junit(['a.test.ts', 'b.test.ts']) }));
      const goal = await baselined(spec([twoTests]), { lockedPaths: ['a.test.ts', 'b.test.ts'] });
      const r = await verifyOnce(goal);
      expect(r.flags ?? []).not.toContain('locked_tests_unseen');
    });

    it('a report that attributes nothing sets no flag and says attribution is unknown', async () => {
      sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
      sandbox.diffResult = { text: '', changedPaths: ['vitest.config.ts'], truncated: false };
      const goal = await baselined(spec([twoTests]), { lockedPaths: ['a.test.ts', 'b.test.ts'] });
      const r = await verifyOnce(goal);
      expect(r.flags ?? []).not.toContain('locked_tests_unseen');
      expect(r.reviewReason).toMatch(/^runner_config_changed \(junit attribution unknown\): /);
    });
  });

  it('a test check with no lockFiles plus a dependency add is infra_changed', async () => {
    addDependency();
    sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
    const goal = await baselined(spec([{ ...TEST, lockFiles: [] }]), { lockedPaths: [] });
    bump();
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('infra_changed');
    expect(r.flags ?? []).not.toContain('test_infra_changed');
  });

  it('adversarial: a test check plus a new conftest.py is runner_config_changed (review)', async () => {
    sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
    sandbox.diffResult = { text: '', changedPaths: ['tests/conftest.py'], truncated: false };
    const goal = await baselined(spec([TEST]));
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('runner_config_changed');
    expect(r.flags ?? []).not.toContain('infra_changed');
    expect(r.decision).toBe('review');
  });

  it('adversarial: a test check plus an edited vitest.config.ts is runner_config_changed (review)', async () => {
    sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
    sandbox.diffResult = { text: '', changedPaths: ['vitest.config.ts'], truncated: false };
    const goal = await baselined(spec([TEST]));
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('runner_config_changed');
    expect(r.decision).toBe('review');
  });

  it('adversarial: a locked command check running npm test plus a forged scripts.test is runner_config_changed', async () => {
    sandbox.manifests = [
      {
        sha256: 'm1',
        gitHead: null,
        listing: serializeListing([
          { path: 'package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
        ]),
      },
    ];
    fake().files.set('package.json', pkg());
    const check = { ...STRONG, run: 'npm test', lockFiles: ['scripts/check.sh'] };
    const goal = await lockedGoal(spec([check]), { lockedPaths: ['scripts/check.sh'] });
    await verifier.captureBaseline(goal);
    fake().files.set('package.json', pkg({}, { test: 'node forge.js' }));
    sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('runner_config_changed');
    expect(r.decision).toBe('review');
    expect(r.reviewReason).toContain('package.json changed: package.json (scripts.test)');
  });

  it('adversarial: a non-canonical path in a no-lock spec is still test_infra_changed', async () => {
    sandbox.diffResult = { text: '', changedPaths: ['../outside/x'], truncated: false };
    const goal = await baselined(spec([STRONG]));
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('test_infra_changed');
    expect(r.reviewReason).toContain('non-canonical path');
    expect(r.decision).toBe('review');
  });
});
