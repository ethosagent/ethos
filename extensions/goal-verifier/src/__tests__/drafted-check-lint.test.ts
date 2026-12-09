// The drafted-check lints (drafted-check-lint.ts). Live evidence: goal g_593e1488b8f745fc was rejected
// with `stdout must contain "# fail 0"` while node 24's `node --test` printed `ℹ fail 0` and exited 0;
// goal g_6e76d9e891c7409d passed checks that installed with `npm install`, then CI's `npm ci` failed on
// a lock file out of sync with package.json.

import type { CommandCheck, ExecutableCheck, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { dropReporterOutputMatchers, strictLockfileInstalls } from '../drafted-check-lint';

const spec = (...checks: ExecutableCheck[]): VerifierSpec =>
  ({ version: 1, checks, rubric: [], threshold: 1 }) as unknown as VerifierSpec;

const cmd = (over: Partial<CommandCheck>): CommandCheck => ({
  id: 'tests',
  kind: 'command',
  description: 'the tests pass',
  run: 'npm test',
  ...over,
});

describe('dropReporterOutputMatchers', () => {
  it('drops a stdout "contains # fail 0" paired with exit 0: the exit code decides', () => {
    const out = dropReporterOutputMatchers(
      spec(cmd({ stdout: { op: 'contains', value: '# fail 0' } })),
      'Add a login page; the tests pass',
    );
    expect(out.spec.checks[0]).toEqual(cmd({}));
    expect(out.notes).toEqual([expect.stringContaining('check tests matched the test reporter')]);
  });

  it('drops the spec-reporter form, "# pass", and a regex on the summary line', () => {
    for (const stdout of [
      { op: 'contains', value: 'ℹ fail 0' },
      { op: 'contains', value: '# pass 3' },
      { op: 'regex', pattern: String.raw`#\s*fail\s+0` },
    ] as const) {
      const out = dropReporterOutputMatchers(spec(cmd({ stdout })), 'tests pass');
      expect((out.spec.checks[0] as CommandCheck).stdout).toBeUndefined();
    }
  });

  it('keeps a matcher on what the program prints, a non-zero exit, and a goal that asks for the line', () => {
    const own = spec(cmd({ stdout: { op: 'contains', value: 'Login ok' } }));
    expect(dropReporterOutputMatchers(own, 'x')).toEqual({ spec: own, notes: [] });
    const failing = spec(cmd({ expectExit: 1, stdout: { op: 'contains', value: '# fail 1' } }));
    expect(dropReporterOutputMatchers(failing, 'x')).toEqual({ spec: failing, notes: [] });
    const asked = spec(cmd({ stdout: { op: 'contains', value: '# fail 0' } }));
    expect(dropReporterOutputMatchers(asked, 'The TAP output ends with "# fail 0"')).toEqual({
      spec: asked,
      notes: [],
    });
  });
});

describe('strictLockfileInstalls', () => {
  const run = (r: string, locks: string[]) =>
    (strictLockfileInstalls(spec(cmd({ run: r })), new Set(locks)).spec.checks[0] as CommandCheck)
      .run;

  it('rewrites a bare install to the strict lockfile install when the lockfile exists', () => {
    expect(run('npm install && npm test', ['package-lock.json'])).toBe('npm ci && npm test');
    expect(run('npm i --no-audit && npm test', ['package-lock.json'])).toBe(
      'npm ci --no-audit && npm test',
    );
    expect(run('pnpm install && pnpm test', ['pnpm-lock.yaml'])).toBe(
      'pnpm install --frozen-lockfile && pnpm test',
    );
    expect(run('yarn && yarn test', ['yarn.lock'])).toBe(
      'yarn install --frozen-lockfile && yarn test',
    );
    expect(run('yarn install; yarn test', ['yarn.lock'])).toBe(
      'yarn install --frozen-lockfile; yarn test',
    );
  });

  it('notes each rewritten check for the approver', () => {
    const out = strictLockfileInstalls(
      spec(cmd({ run: 'npm install && npm test' })),
      new Set(['package-lock.json']),
    );
    expect(out.notes).toEqual([expect.stringContaining('it now runs "npm ci && npm test"')]);
  });

  it('leaves it alone with no lockfile, an added package, an already strict install, or another manager', () => {
    expect(run('npm install && npm test', [])).toBe('npm install && npm test');
    expect(run('npm install left-pad', ['package-lock.json'])).toBe('npm install left-pad');
    expect(run('npm ci && npm test', ['package-lock.json'])).toBe('npm ci && npm test');
    expect(run('pnpm install --frozen-lockfile', ['pnpm-lock.yaml'])).toBe(
      'pnpm install --frozen-lockfile',
    );
    expect(run('npm install && npm test', ['yarn.lock'])).toBe('npm install && npm test');
    expect(run('yarn test', ['yarn.lock'])).toBe('yarn test');
  });
});
