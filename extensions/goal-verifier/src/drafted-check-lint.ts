import type { ExecutableCheck, Matcher, VerifierSpec } from '@ethosagent/types';
import { JUNIT_REPORT_PATH } from './docker-sandbox-scripts';

/**
 * Two lints on DRAFTED specs only (`goal_propose_checks`, extensions/tools-goals/src/index.ts), beside
 * `grantInstallNetwork`; a locked spec is immutable and never passes through them. Both are pure and
 * return the notes the approver sees. Pinned by __tests__/drafted-check-lint.test.ts and tools-goals
 * __tests__/propose-checks-lint.test.ts.
 *
 * `dropReporterOutputMatchers`: a test run is judged by its exit code, not by its reporter's summary
 * text. A `command` check that expects exit 0 AND matches a reporter summary line in stdout or stderr
 * (TAP `# fail 0`, node's spec reporter `ℹ fail 0`) fails correct code whenever the reporter differs
 * (node 24's default `node --test` reporter prints `ℹ fail 0`, never `# fail 0`). The matcher is
 * dropped and the exit code decides. Kept when the goal text itself names such a line (the goal asks
 * for that output). Limitation: only the summary words of TAP and node's spec reporter are matched
 * (tests, suites, pass, fail, cancelled, skipped, todo, duration_ms), not mocha's `0 failing` style.
 *
 * `strictLockfileInstalls`: a check that installs with `npm install` tolerates a lock file out of sync
 * with package.json, which CI's `npm ci` rejects. When the workspace has the manager's lockfile, a bare
 * install is rewritten to the strict lockfile install: `npm ci` (package-lock.json),
 * `pnpm install --frozen-lockfile` (pnpm-lock.yaml), `yarn install --frozen-lockfile` (yarn.lock).
 * Only a bare install (flags allowed, no package names) at the start of a shell command is rewritten;
 * one that adds a package is left alone. Limitation: the lockfile is looked up at the workspace root, so
 * a `cd sub && npm install` with its lockfile only in `sub/` is not rewritten, and text in quotes
 * (`sh -c "npm install"`) is not matched.
 */

const SUMMARY_WORDS = '(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)';
/** A reporter summary line in plain text: `# fail 0`, `ℹ pass 3`. */
const SUMMARY_TEXT = new RegExp(String.raw`(?:^|[^\w#])(?:#|ℹ)\s*${SUMMARY_WORDS}\b`, 'i');
/** The same in a regex pattern: `#\s*fail 0`, `# fail\s+0`, `ℹ fail`. */
const SUMMARY_PATTERN = new RegExp(
  String.raw`(?:#|ℹ|\\u2139)(?:\s|\\s[*+?]?)*${SUMMARY_WORDS}\b`,
  'i',
);

function reporterSpecific(m: Matcher | undefined): string | null {
  if (m === undefined) return null;
  if ((m.op === 'contains' || m.op === 'equals') && SUMMARY_TEXT.test(m.value)) return m.value;
  if (m.op === 'regex' && SUMMARY_PATTERN.test(m.pattern)) return m.pattern;
  return null;
}

/** Pure. Drops reporter-summary matchers from exit-0 `command` checks; one note per changed check. */
export function dropReporterOutputMatchers(
  spec: VerifierSpec,
  goalText: string,
): { spec: VerifierSpec; notes: string[] } {
  if (SUMMARY_TEXT.test(goalText)) return { spec, notes: [] };
  const notes: string[] = [];
  const checks = spec.checks.map((c): ExecutableCheck => {
    if (c.kind !== 'command' || (c.expectExit ?? 0) !== 0) return c;
    const out = reporterSpecific(c.stdout);
    const err = reporterSpecific(c.stderr);
    if (out === null && err === null) return c;
    const { stdout, stderr, ...rest } = c;
    const next: ExecutableCheck = {
      ...rest,
      ...(out === null && stdout !== undefined ? { stdout } : {}),
      ...(err === null && stderr !== undefined ? { stderr } : {}),
    };
    notes.push(
      `check ${c.id} matched the test reporter's summary text (${out ?? err}); that text differs between reporters ` +
        '(node --test prints "ℹ fail 0", TAP prints "# fail 0"), so the matcher was dropped and exit code 0 decides',
    );
    return next;
  });
  return { spec: notes.length === 0 ? spec : { ...spec, checks }, notes };
}

/** A run that names the report path, or points jest-junit's output dir at the sandbox's /out. */
const WRITES_REPORT = new RegExp(
  String.raw`${JUNIT_REPORT_PATH.replace(/[./]/g, '\\$&')}|JEST_JUNIT_OUTPUT_DIR=\/out\b`,
);

/**
 * Pure. `junitReportWarnings`: a `test` check with `report: junit` passes only if its own process writes
 * the report to `JUNIT_REPORT_PATH` (docker-sandbox.ts readJUnit fetches that one file; check-run.ts fails
 * a missing one). A run that never names that path is warned about, not rewritten: the planner sees the
 * note in the draft result. Limitation: a script that writes the path indirectly (`npm run ci-test`) is
 * warned about too; the note is advice, the verifier still decides.
 */
export function junitReportWarnings(spec: VerifierSpec): string[] {
  return spec.checks.flatMap((c) =>
    c.kind === 'test' && c.report === 'junit' && !WRITES_REPORT.test(c.run)
      ? [
          `check ${c.id} expects a JUnit report but its run never writes ${JUNIT_REPORT_PATH}; the verifier ` +
            `reads only that file, so the check fails as "the junit report is missing". Make the run write it ` +
            `(for jest-junit set JEST_JUNIT_OUTPUT_FILE=${JUNIT_REPORT_PATH}; for vitest use ` +
            `--reporter=junit --outputFile.junit=${JUNIT_REPORT_PATH}) and propose the checks again`,
        ]
      : [],
  );
}

/** One `playwright install` command, up to the end of its shell command. */
const PLAYWRIGHT_INSTALL = /\bplaywright\s+install\b[^;&|\n]*/g;

/**
 * Pure. `dropRootOnlySetup`: the check sandbox runs as a non-root user on the Playwright image, which already
 * ships the browsers' system dependencies, so `playwright install --with-deps` asks for root (`su`) and fails before
 * any test runs (live g_5fc84b9377b24b38: "su: Authentication failure"). The flag is dropped from each
 * `playwright install` in a `command` or `test` check's run, the browser args kept; one note per changed check.
 * Limitation: only `--with-deps` is rewritten; `apt-get`, `sudo` and `playwright install-deps` are left to the
 * drafting prompt (goal-runner prompts.ts `GOAL_DRAFTING_PARAGRAPH`) and the mission's setup diagnosis.
 */
export function dropRootOnlySetup(spec: VerifierSpec): { spec: VerifierSpec; notes: string[] } {
  const notes: string[] = [];
  const checks = spec.checks.map((c): ExecutableCheck => {
    if (c.kind !== 'command' && c.kind !== 'test') return c;
    const run = c.run.replace(PLAYWRIGHT_INSTALL, (seg) => seg.replace(/\s+--with-deps\b/g, ''));
    if (run === c.run) return c;
    notes.push(
      `check ${c.id} ran \`playwright install --with-deps\`, which needs root; the check sandbox has no root and ` +
        `its Playwright image already has the browsers' system dependencies, so it now runs "${run}"`,
    );
    return { ...c, run };
  });
  return { spec: notes.length === 0 ? spec : { ...spec, checks }, notes };
}

/** The lockfiles `strictLockfileInstalls` reads; `existingFiles` is asked for exactly these. */
export const INSTALL_LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'] as const;

const AT_COMMAND_START = String.raw`(?<=^|[\s;&|(])`;
/** Flags only (no package names), then the end of the command. */
const FLAGS_TO_END = String.raw`((?:\s+--?[A-Za-z][\w-]*(?:=\S+)?)*)(?=\s*(?:$|[;&|)]))`;
const NPM_INSTALL = new RegExp(
  String.raw`${AT_COMMAND_START}npm\s+(?:install|i)${FLAGS_TO_END}`,
  'g',
);
const PNPM_INSTALL = new RegExp(
  String.raw`${AT_COMMAND_START}pnpm\s+(?:install|i)${FLAGS_TO_END}`,
  'g',
);
const YARN_INSTALL = new RegExp(
  String.raw`${AT_COMMAND_START}yarn(?:\s+install)?${FLAGS_TO_END}`,
  'g',
);
const FROZEN = /--(?:no-)?frozen-lockfile|--immutable/;

function strictRun(run: string, lockfiles: ReadonlySet<string>): string {
  let next = run;
  if (lockfiles.has('package-lock.json')) {
    next = next.replace(NPM_INSTALL, (_m, flags: string) => `npm ci${flags}`);
  }
  if (lockfiles.has('pnpm-lock.yaml')) {
    next = next.replace(PNPM_INSTALL, (m, flags: string) =>
      FROZEN.test(flags) ? m : `pnpm install${flags} --frozen-lockfile`,
    );
  }
  if (lockfiles.has('yarn.lock')) {
    next = next.replace(YARN_INSTALL, (m, flags: string) =>
      FROZEN.test(flags) ? m : `yarn install${flags} --frozen-lockfile`,
    );
  }
  return next;
}

/**
 * Pure. `lockfiles` is which of `INSTALL_LOCKFILES` exist in the goal's workspace now. Rewrites each
 * `command` or `test` check's bare install to the strict lockfile install; one note per changed check.
 */
export function strictLockfileInstalls(
  spec: VerifierSpec,
  lockfiles: ReadonlySet<string>,
): { spec: VerifierSpec; notes: string[] } {
  if (lockfiles.size === 0) return { spec, notes: [] };
  const notes: string[] = [];
  const checks = spec.checks.map((c): ExecutableCheck => {
    if (c.kind !== 'command' && c.kind !== 'test') return c;
    const run = strictRun(c.run, lockfiles);
    if (run === c.run) return c;
    notes.push(
      `check ${c.id} installed without its lockfile (${c.run}); it now runs "${run}", the strict lockfile ` +
        'install CI uses, so a lock file out of sync with package.json fails the check',
    );
    return { ...c, run };
  });
  return { spec: notes.length === 0 ? spec : { ...spec, checks }, notes };
}
