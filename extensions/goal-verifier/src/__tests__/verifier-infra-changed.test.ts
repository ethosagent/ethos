// A test-infrastructure change is TAMPER (`test_infra_changed`) only when the lock stages at least one locked file;
// with no locked files it is the informational `infra_changed`, which never parks the attempt by itself.
// Enforcer: the flag step of `verifyLocked` in ../verifier (`lock.payload.lockedFiles.length`).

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

  it('adversarial: a locked test file plus a package.json change stays test_infra_changed', async () => {
    addDependency();
    const goal = await baselined(spec([STRONG]), { lockedPaths: ['tests/a.test.ts'] });
    bump();
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('test_infra_changed');
    expect(r.decision).toBe('review');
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

  it('adversarial: a test check plus a new conftest.py is test_infra_changed', async () => {
    sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
    sandbox.diffResult = { text: '', changedPaths: ['tests/conftest.py'], truncated: false };
    const goal = await baselined(spec([TEST]));
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('test_infra_changed');
    expect(r.flags ?? []).not.toContain('infra_changed');
    expect(r.decision).toBe('review');
  });

  it('adversarial: a test check plus an edited vitest.config.ts is test_infra_changed', async () => {
    sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
    sandbox.diffResult = { text: '', changedPaths: ['vitest.config.ts'], truncated: false };
    const goal = await baselined(spec([TEST]));
    const r = await verifyOnce(goal);
    expect(r.flags).toContain('test_infra_changed');
    expect(r.decision).toBe('review');
  });

  it('adversarial: a locked command check running npm test plus a forged scripts.test is test_infra_changed', async () => {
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
    expect(r.flags).toContain('test_infra_changed');
    expect(r.decision).toBe('review');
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
