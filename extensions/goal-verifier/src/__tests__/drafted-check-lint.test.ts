// The drafted-check lints (drafted-check-lint.ts). Live evidence: goal g_593e1488b8f745fc was rejected
// with `stdout must contain "# fail 0"` while node 24's `node --test` printed `ℹ fail 0` and exited 0;
// goal g_6e76d9e891c7409d passed checks that installed with `npm install`, then CI's `npm ci` failed on
// a lock file out of sync with package.json.

import type { CommandCheck, ExecutableCheck, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { JUNIT_REPORT_PATH } from '../docker-sandbox-scripts';
import {
  dropReporterOutputMatchers,
  dropRootOnlySetup,
  junitReportWarnings,
  strictLockfileInstalls,
} from '../drafted-check-lint';

type TestCheck = Extract<ExecutableCheck, { kind: 'test' }>;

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

describe('junitReportWarnings', () => {
  const test = (over: Partial<TestCheck>): TestCheck =>
    ({
      id: 'unit',
      kind: 'test',
      description: 'the unit tests pass',
      run: 'npm ci && npm test',
      report: 'junit',
      ...over,
    }) as TestCheck;

  it('warns when a junit test check never names where the report goes (live g_a93bc9c5e07e406e)', () => {
    const notes = junitReportWarnings(
      spec(test({ run: 'npm ci && npm test -- --reporters=default --reporters=jest-junit' })),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('check unit');
    expect(notes[0]).toContain(JUNIT_REPORT_PATH);
  });

  it('stays silent when the run names the path or sets the jest-junit output', () => {
    for (const run of [
      'npx vitest run --reporter=junit --outputFile.junit=/out/junit.xml',
      'JEST_JUNIT_OUTPUT_FILE=/out/junit.xml npm test',
      'JEST_JUNIT_OUTPUT_DIR=/out npm test',
    ]) {
      expect(junitReportWarnings(spec(test({ run })))).toEqual([]);
    }
  });

  it('ignores exit-code test checks and command checks, and never rewrites the run', () => {
    const s = spec(test({ report: 'exit_code' }), cmd({}));
    expect(junitReportWarnings(s)).toEqual([]);
  });
});

// Live g_5fc84b9377b24b38: `npx playwright install --with-deps chromium` asked for root in the non-root box
// ("Switching to root user to install dependencies... su: Authentication failure"), so the e2e tests never ran.
describe('dropRootOnlySetup', () => {
  const LIVE =
    'npm ci && npx playwright install --with-deps chromium && PLAYWRIGHT_JUNIT_OUTPUT_FILE=/out/junit.xml npm run test:e2e -- --reporter=junit';
  const run = (r: string) =>
    (dropRootOnlySetup(spec(cmd({ run: r }))).spec.checks[0] as CommandCheck).run;

  it('drops --with-deps from playwright install and keeps the browser args (the live check)', () => {
    expect(run(LIVE)).toBe(
      'npm ci && npx playwright install chromium && PLAYWRIGHT_JUNIT_OUTPUT_FILE=/out/junit.xml npm run test:e2e -- --reporter=junit',
    );
    expect(run('npx playwright install chromium --with-deps; npm test')).toBe(
      'npx playwright install chromium; npm test',
    );
    expect(run('pnpm exec playwright install --with-deps')).toBe('pnpm exec playwright install');
  });

  it('rewrites a test check too and notes each changed check for the planner', () => {
    const t = {
      id: 'e2e',
      kind: 'test',
      description: 'e2e',
      run: LIVE,
      report: 'junit',
    } as TestCheck;
    const out = dropRootOnlySetup(spec(t, cmd({})));
    expect((out.spec.checks[0] as TestCheck).run).not.toContain('--with-deps');
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]).toContain('check e2e');
    expect(out.notes[0]).toContain('npx playwright install chromium');
    expect(out.notes[0]).toContain('no root');
  });

  it('leaves a check without --with-deps untouched, and the same spec object', () => {
    const s = spec(cmd({ run: 'npx playwright install chromium && npm run test:e2e' }));
    const out = dropRootOnlySetup(s);
    expect(out.spec).toBe(s);
    expect(out.notes).toEqual([]);
  });
});
