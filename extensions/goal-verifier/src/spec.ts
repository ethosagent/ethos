import type {
  CheckStrength,
  CommandCheck,
  ExecutableCheck,
  FileCheck,
  HttpCheck,
  Matcher,
  RubricItem,
  SecretRefString,
  SqlCheck,
  TestCheck,
  VerifierSpec,
} from '@ethosagent/types';

export interface SpecIssue {
  path: string;
  message: string;
}

export const MAX_CHECKS = 20;
export const MAX_RUBRIC = 10;
export const MAX_TIMEOUT_SEC = 600;
export const DEFAULT_TIMEOUT_SEC = 120;
const DEFAULT_THRESHOLD = 0.8;
const MAX_DESCRIPTION = 300;
const MAX_REGEX_PATTERN = 200;
const MAX_FILE_BYTES = 1024 * 1024;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const SECRET_REF_RE = /^\$\{secrets:[A-Za-z0-9_./-]+\}$/;
const SECRET_OPEN = ['$', '{secrets:'].join('');
const GLOB_CHARS_RE = /[*?[\]{}!]/;
const SQL_DRIVERS = ['postgres', 'sqlite', 'clickhouse', 'mysql'] as const;
const RUBRIC_EVIDENCE = ['diff', 'check_results', 'worker_summary'] as const;

type Obj = Record<string, unknown>;

function isObj(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function isStr(x: unknown): x is string {
  return typeof x === 'string';
}
export function isSecretRef(x: unknown): x is SecretRefString {
  return isStr(x) && SECRET_REF_RE.test(x);
}
function oneOf<T extends string>(x: unknown, set: readonly T[]): x is T {
  return isStr(x) && (set as readonly string[]).includes(x);
}

class Collector {
  readonly issues: SpecIssue[] = [];
  add(path: string, message: string): void {
    this.issues.push({ path, message });
  }
  fail(path: string, message: string): null {
    this.add(path, message);
    return null;
  }
}

/** Repo-relative, forward-slash, no `..`, no absolute path, no glob characters. */
function relPathProblem(p: string): string | null {
  if (p.length === 0) return 'must not be empty';
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p))
    return 'must be repo-relative, not absolute';
  if (p.includes('\0') || p.includes('\\')) return 'must not contain backslashes or NUL';
  if (p.split('/').some((seg) => seg === '..')) return 'must not contain ".."';
  if (GLOB_CHARS_RE.test(p)) return 'must not contain glob characters';
  return null;
}

function readFinite(v: unknown, path: string, c: Collector): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    c.add(path, 'must be a finite number');
    return null;
  }
  return v;
}

function readPath(v: unknown, path: string, c: Collector): string | null {
  if (!isStr(v)) {
    c.add(path, 'must be a string');
    return null;
  }
  const problem = relPathProblem(v);
  if (problem) {
    c.add(path, problem);
    return null;
  }
  return v;
}

function readMatcher(v: unknown, path: string, c: Collector): Matcher | null {
  if (!isObj(v)) {
    c.add(path, 'must be a matcher object');
    return null;
  }
  switch (v.op) {
    case 'equals': {
      if (!isStr(v.value)) return c.fail(`${path}.value`, 'must be a string');
      return v.trim === undefined
        ? { op: 'equals', value: v.value }
        : readTrim(v.value, v.trim, path, c);
    }
    case 'contains':
    case 'not_contains': {
      if (!isStr(v.value)) return c.fail(`${path}.value`, 'must be a string');
      return { op: v.op, value: v.value };
    }
    case 'regex': {
      if (!isStr(v.pattern)) return c.fail(`${path}.pattern`, 'must be a string');
      if (v.pattern.length > MAX_REGEX_PATTERN) {
        return c.fail(`${path}.pattern`, `must be at most ${MAX_REGEX_PATTERN} chars`);
      }
      try {
        new RegExp(v.pattern);
      } catch {
        return c.fail(`${path}.pattern`, 'does not compile as a regular expression');
      }
      if (v.flags === undefined) return { op: 'regex', pattern: v.pattern };
      if (v.flags === 'i' || v.flags === 'm' || v.flags === 'im') {
        return { op: 'regex', pattern: v.pattern, flags: v.flags };
      }
      return c.fail(`${path}.flags`, 'must be "i", "m" or "im"');
    }
    case 'json_equals': {
      if (!isStr(v.path) || !v.path.startsWith('$')) {
        return c.fail(`${path}.path`, 'must be a JSON path starting with "$"');
      }
      const val = v.value;
      if (val === null || isStr(val) || typeof val === 'boolean') {
        return { op: 'json_equals', path: v.path, value: val };
      }
      if (typeof val === 'number' && Number.isFinite(val))
        return { op: 'json_equals', path: v.path, value: val };
      return c.fail(`${path}.value`, 'must be a string, finite number, boolean or null');
    }
    case 'number': {
      const cmps = ['==', '!=', '<', '<=', '>', '>='] as const;
      if (!oneOf(v.cmp, cmps)) return c.fail(`${path}.cmp`, 'must be one of ==, !=, <, <=, >, >=');
      const value = readFinite(v.value, `${path}.value`, c);
      if (value === null) return null;
      if (v.path === undefined) return { op: 'number', cmp: v.cmp, value };
      if (!isStr(v.path)) return c.fail(`${path}.path`, 'must be a string');
      return { op: 'number', cmp: v.cmp, value, path: v.path };
    }
    default:
      c.add(
        `${path}.op`,
        'must be one of equals, contains, not_contains, regex, json_equals, number',
      );
      return null;
  }
}

function readTrim(value: string, trim: unknown, path: string, c: Collector): Matcher | null {
  if (typeof trim !== 'boolean') return c.fail(`${path}.trim`, 'must be a boolean');
  return { op: 'equals', value, trim };
}

/** C0 controls except TAB, LF and CR (CR has its own message). */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return true;
  }
  return false;
}

/**
 * Conservative, dialect-free gate (not a SQL parser). Quoting is ignored on purpose.
 * Refused anywhere: any comment syntax (`--`, `/*`; dialects disagree on where they end),
 * carriage returns, other control characters (NUL etc.), lines that are exactly `/` or `go`
 * (statement terminators of sqlplus, sqlcmd and the sqlite3 shell when fed on stdin),
 * `;` except one trailing, backslash, `#`, backtick and dollar quotes.
 * The query must then start with SELECT or WITH. The sandbox also passes the query by argv, never stdin.
 */
function sqlProblem(q: string): string | null {
  const body = q.replace(/;\s*$/, '');
  if (body.includes('--') || body.includes('/*')) return 'must not contain comments';
  if (body.includes('\r')) return 'must not contain carriage returns';
  if (hasControlChar(body)) return 'must not contain control characters';
  if (body.split('\n').some((l) => /^(\/|go)$/i.test(l.trim())))
    return 'must not contain a line that is only "/" or "go"';
  if (body.includes(';')) return 'must be a single statement (no ";" except one trailing)';
  if (/[\\#`]/.test(body)) return 'must not contain backslashes, "#" or backticks';
  if (/\$([A-Za-z_][A-Za-z0-9_]*)?\$/.test(body)) return 'must not use dollar-quoted strings';
  if (!/^\s*(select|with)\b/i.test(body)) return 'must start with SELECT or WITH';
  return null;
}

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/**
 * Names a check may not declare. Beyond the dynamic-loader and shell hooks, every name the host
 * docker CLI reads is denied (DOCKER_*, BUILDX_*, BUILDKIT_*, COMPOSE_*, proxies, XDG_*, SSH_*,
 * USERPROFILE, TMPDIR): declared values are merged into the docker CLI's environment, where
 * DOCKER_HOST would redirect the runner's daemon. The sandbox refuses these again before spawn
 * (docker-sandbox.ts `assertEnvNames`); both use this one pattern.
 */
export const CHECK_ENV_DENY_RE =
  /^(LD_|DYLD_|DOCKER_|BUILDX_|BUILDKIT_|COMPOSE_|XDG_|SSH_|SSL_CERT_)|^(BASH_ENV|ENV|PATH|HOME|SHELL|USERPROFILE|TMPDIR|TMP|TEMP|GODEBUG|GOTRACEBACK|SHELLOPTS|BASHOPTS|PS4|POSIXLY_CORRECT|GCONV_PATH|GLOBIGNORE|LOCPATH)$|^(HTTP|HTTPS|ALL|NO)_PROXY$/i;
const ENV_DENY_RE = CHECK_ENV_DENY_RE;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function readBase(
  v: Obj,
  path: string,
  c: Collector,
  defaultBaseline: 'fail_to_pass' | 'any',
): { timeoutSec: number; baseline: 'fail_to_pass' | 'pass_to_pass' | 'any'; description: string } {
  let description = '';
  if (!isStr(v.description) || v.description.length === 0) {
    c.add(`${path}.description`, 'must be a non-empty string');
  } else if (v.description.length > MAX_DESCRIPTION) {
    c.add(`${path}.description`, `must be at most ${MAX_DESCRIPTION} chars`);
  } else {
    description = v.description;
  }
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (v.timeoutSec !== undefined) {
    const t = readFinite(v.timeoutSec, `${path}.timeoutSec`, c);
    if (t !== null) {
      if (!Number.isInteger(t) || t < 1 || t > MAX_TIMEOUT_SEC) {
        c.add(`${path}.timeoutSec`, `must be an integer between 1 and ${MAX_TIMEOUT_SEC}`);
      } else {
        timeoutSec = t;
      }
    }
  }
  let baseline = defaultBaseline as 'fail_to_pass' | 'pass_to_pass' | 'any';
  if (v.baseline !== undefined) {
    if (oneOf(v.baseline, ['fail_to_pass', 'pass_to_pass', 'any'] as const)) baseline = v.baseline;
    else c.add(`${path}.baseline`, 'must be fail_to_pass, pass_to_pass or any');
  }
  return { timeoutSec, baseline, description };
}

function readRun(v: Obj, path: string, c: Collector): string {
  if (!isStr(v.run) || v.run.trim().length === 0) {
    c.add(`${path}.run`, 'must be a non-empty string');
    return '';
  }
  return v.run;
}

function readPathList(v: unknown, path: string, c: Collector): string[] {
  if (!Array.isArray(v)) {
    c.add(path, 'must be an array of repo-relative paths');
    return [];
  }
  const out: string[] = [];
  v.forEach((p, i) => {
    const ok = readPath(p, `${path}[${i}]`, c);
    if (ok !== null) out.push(ok);
  });
  return out;
}

function readTest(v: Obj, path: string, c: Collector, id: string): TestCheck {
  const base = readBase(v, path, c, 'fail_to_pass');
  const run = readRun(v, path, c);
  const lockFiles =
    v.lockFiles === undefined ? [] : readPathList(v.lockFiles, `${path}.lockFiles`, c);
  // lockFiles is optional: a test check that locks nothing runs tests the goal writes, the same trust as a
  // `command` check running `npm test`. Pinned by spec.test.ts rows "test check with no lockFiles is valid".
  const report = v.report;
  if (report !== 'junit' && report !== 'exit_code')
    c.add(`${path}.report`, 'must be "junit" or "exit_code"');
  const check: TestCheck = {
    id,
    kind: 'test',
    ...base,
    run,
    lockFiles,
    report: report === 'exit_code' ? 'exit_code' : 'junit',
  };
  if (v.network !== undefined) {
    if (v.network === 'none' || v.network === 'egress') check.network = v.network;
    else c.add(`${path}.network`, 'must be "none" or "egress"');
  }
  if (check.report === 'junit') {
    check.minPassed = 1;
    if (v.minPassed !== undefined) {
      const n = readFinite(v.minPassed, `${path}.minPassed`, c);
      if (n !== null) {
        if (!Number.isInteger(n) || n < 1) c.add(`${path}.minPassed`, 'must be an integer >= 1');
        else check.minPassed = n;
      }
    }
  } else if (v.minPassed !== undefined) {
    c.add(`${path}.minPassed`, 'applies to junit reports only');
  }
  if (v.requiredTests !== undefined) {
    if (check.report !== 'junit') c.add(`${path}.requiredTests`, 'applies to junit reports only');
    else if (!Array.isArray(v.requiredTests) || !v.requiredTests.every(isStr)) {
      c.add(`${path}.requiredTests`, 'must be an array of strings');
    } else {
      check.requiredTests = [...v.requiredTests];
    }
  }
  return check;
}

function readCommand(v: Obj, path: string, c: Collector, id: string): CommandCheck {
  const base = readBase(v, path, c, 'any');
  const check: CommandCheck = {
    id,
    kind: 'command',
    ...base,
    run: readRun(v, path, c),
    expectExit: 0,
    network: 'none',
    workspace: 'snapshot',
  };
  if (v.expectExit !== undefined) {
    const n = readFinite(v.expectExit, `${path}.expectExit`, c);
    if (n !== null) {
      if (!Number.isInteger(n) || n < 0 || n > 255)
        c.add(`${path}.expectExit`, 'must be an integer 0-255');
      else check.expectExit = n;
    }
  }
  if (v.stdout !== undefined) {
    const m = readMatcher(v.stdout, `${path}.stdout`, c);
    if (m) check.stdout = m;
  }
  if (v.stderr !== undefined) {
    const m = readMatcher(v.stderr, `${path}.stderr`, c);
    if (m) check.stderr = m;
  }
  if (v.network !== undefined) {
    if (v.network === 'none' || v.network === 'egress') check.network = v.network;
    else c.add(`${path}.network`, 'must be "none" or "egress"');
  }
  if (v.workspace !== undefined) {
    if (v.workspace === 'snapshot' || v.workspace === 'readonly') check.workspace = v.workspace;
    else c.add(`${path}.workspace`, 'must be "snapshot" or "readonly"');
  }
  if (v.env !== undefined) {
    if (!isObj(v.env)) c.add(`${path}.env`, 'must be an object of secret references');
    else {
      const env: Record<string, SecretRefString> = {};
      for (const [k, val] of Object.entries(v.env)) {
        if (!ENV_NAME_RE.test(k) || ENV_DENY_RE.test(k)) {
          c.add(`${path}.env.${k}`, 'is not an allowed environment variable name');
        } else if (isSecretRef(val)) env[k] = val;
        else
          c.add(
            `${path}.env.${k}`,
            `must be a ${SECRET_OPEN}NAME} reference, never an inline value`,
          );
      }
      check.env = env;
    }
  }
  if (v.lockFiles !== undefined)
    check.lockFiles = readPathList(v.lockFiles, `${path}.lockFiles`, c);
  return check;
}

function readHttp(v: Obj, path: string, c: Collector, id: string): HttpCheck {
  const base = readBase(v, path, c, 'any');
  const method = v.method;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST')
    c.add(`${path}.method`, 'must be GET, HEAD or POST');
  let url = '';
  if (!isStr(v.url)) c.add(`${path}.url`, 'must be a string');
  else {
    try {
      const u = new URL(v.url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:')
        c.add(`${path}.url`, 'must use http: or https:');
      else if (u.username !== '' || u.password !== '')
        c.add(`${path}.url`, 'must not contain userinfo');
      else url = v.url;
    } catch {
      c.add(`${path}.url`, 'is not a valid URL');
    }
  }
  const isStatus = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599;
  let expectStatus: number | number[] = 200;
  if (isStatus(v.expectStatus)) expectStatus = v.expectStatus;
  else if (
    Array.isArray(v.expectStatus) &&
    v.expectStatus.length > 0 &&
    v.expectStatus.every(isStatus)
  ) {
    expectStatus = [...v.expectStatus];
  } else
    c.add(`${path}.expectStatus`, 'must be an HTTP status (100-599) or a non-empty array of them');
  const check: HttpCheck = {
    id,
    kind: 'http',
    ...base,
    method: method === 'HEAD' || method === 'POST' ? method : 'GET',
    url,
    expectStatus,
  };
  if (v.headers !== undefined) {
    if (!isObj(v.headers)) c.add(`${path}.headers`, 'must be an object');
    else {
      const headers: Record<string, string | SecretRefString> = {};
      for (const [k, val] of Object.entries(v.headers)) {
        if (!HEADER_NAME_RE.test(k))
          c.add(`${path}.headers.${k}`, 'is not a valid HTTP header name');
        else if (!isStr(val)) c.add(`${path}.headers.${k}`, 'must be a string');
        else if (val.startsWith(SECRET_OPEN) && !isSecretRef(val)) {
          c.add(
            `${path}.headers.${k}`,
            `looks like a secret reference but is malformed; use ${SECRET_OPEN}NAME}`,
          );
        } else headers[k] = val;
      }
      check.headers = headers;
    }
  }
  if (v.body !== undefined) {
    if (isStr(v.body)) check.body = v.body;
    else c.add(`${path}.body`, 'must be a string');
  }
  if (v.body_match !== undefined) {
    const m = readMatcher(v.body_match, `${path}.body_match`, c);
    if (m) check.body_match = m;
  }
  if (v.allowPrivateNetwork !== undefined) {
    if (typeof v.allowPrivateNetwork === 'boolean')
      check.allowPrivateNetwork = v.allowPrivateNetwork;
    else c.add(`${path}.allowPrivateNetwork`, 'must be a boolean');
  }
  return check;
}

function readSql(
  v: Obj,
  path: string,
  c: Collector,
  id: string,
  drivers: ReadonlySet<string>,
): SqlCheck {
  const base = readBase(v, path, c, 'any');
  let driver: SqlCheck['driver'] = 'postgres';
  if (!oneOf(v.driver, SQL_DRIVERS))
    c.add(`${path}.driver`, `must be one of ${SQL_DRIVERS.join(', ')}`);
  else if (!drivers.has(v.driver))
    c.add(`${path}.driver`, `"${v.driver}" is not a configured driver`);
  else driver = v.driver;
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal secret-ref placeholder, not a template; discarded because an issue is recorded
  let dsn: SecretRefString = '${secrets:INVALID}';
  if (isSecretRef(v.dsn)) dsn = v.dsn;
  else c.add(`${path}.dsn`, `must be a ${SECRET_OPEN}NAME} reference, never an inline DSN`);
  let query = '';
  if (!isStr(v.query)) c.add(`${path}.query`, 'must be a string');
  else {
    const problem = sqlProblem(v.query);
    if (problem) c.add(`${path}.query`, problem);
    else query = v.query;
  }
  const expect = readMatcher(v.expect, `${path}.expect`, c) ?? { op: 'contains', value: '' };
  return { id, kind: 'sql', ...base, driver, dsn, query, expect };
}

function readFile(v: Obj, path: string, c: Collector, id: string): FileCheck {
  const base = readBase(v, path, c, 'any');
  const p = readPath(v.path, `${path}.path`, c) ?? '';
  if (typeof v.exists !== 'boolean') c.add(`${path}.exists`, 'must be a boolean');
  const check: FileCheck = { id, kind: 'file', ...base, path: p, exists: v.exists === true };
  if (v.content !== undefined) {
    const m = readMatcher(v.content, `${path}.content`, c);
    if (m) check.content = m;
  }
  if (v.maxBytes !== undefined) {
    const n = readFinite(v.maxBytes, `${path}.maxBytes`, c);
    if (n !== null) {
      if (!Number.isInteger(n) || n < 1 || n > MAX_FILE_BYTES) {
        c.add(`${path}.maxBytes`, `must be an integer between 1 and ${MAX_FILE_BYTES}`);
      } else check.maxBytes = n;
    }
  }
  return check;
}

function readId(v: Obj, path: string, c: Collector, seen: Set<string>): string {
  if (!isStr(v.id) || !ID_RE.test(v.id)) {
    c.add(`${path}.id`, 'must match ^[a-z0-9][a-z0-9_-]{0,47}$');
    return '';
  }
  if (seen.has(v.id)) c.add(`${path}.id`, `duplicate id "${v.id}"`);
  seen.add(v.id);
  return v.id;
}

function readCheck(
  raw: unknown,
  path: string,
  c: Collector,
  seen: Set<string>,
  drivers: ReadonlySet<string>,
): ExecutableCheck | null {
  if (!isObj(raw)) return c.fail(path, 'must be an object');
  const id = readId(raw, path, c, seen);
  switch (raw.kind) {
    case 'test':
      return readTest(raw, path, c, id);
    case 'command':
      return readCommand(raw, path, c, id);
    case 'http':
      return readHttp(raw, path, c, id);
    case 'sql':
      return readSql(raw, path, c, id, drivers);
    case 'file':
      return readFile(raw, path, c, id);
    default:
      c.add(`${path}.kind`, 'must be one of test, command, http, sql, file');
      return null;
  }
}

function readRubricItem(
  raw: unknown,
  path: string,
  c: Collector,
  seen: Set<string>,
): RubricItem | null {
  if (!isObj(raw)) return c.fail(path, 'must be an object');
  const id = readId(raw, path, c, seen);
  let description = '';
  if (!isStr(raw.description) || raw.description.length === 0)
    c.add(`${path}.description`, 'must be a non-empty string');
  else if (raw.description.length > MAX_DESCRIPTION) {
    c.add(`${path}.description`, `must be at most ${MAX_DESCRIPTION} chars`);
  } else description = raw.description;
  let weight = 1;
  const w = readFinite(raw.weight, `${path}.weight`, c);
  if (w !== null) {
    if (w <= 0) c.add(`${path}.weight`, 'must be greater than 0');
    else weight = w;
  }
  const evidence: RubricItem['evidence'] = [];
  if (!Array.isArray(raw.evidence) || raw.evidence.length === 0) {
    c.add(`${path}.evidence`, 'must be a non-empty array');
  } else {
    raw.evidence.forEach((e, i) => {
      if (oneOf(e, RUBRIC_EVIDENCE)) evidence.push(e);
      else if (isStr(e) && e.startsWith('files:')) {
        const problem = relPathProblem(e.slice('files:'.length));
        if (problem) c.add(`${path}.evidence[${i}]`, `files: path ${problem}`);
        else evidence.push(`files:${e.slice('files:'.length)}`);
      } else
        c.add(
          `${path}.evidence[${i}]`,
          'must be diff, check_results, worker_summary or files:<path>',
        );
    });
  }
  return { id, description, weight, evidence };
}

export function validateCheckSpec(
  raw: unknown,
  opts: { configuredDrivers: ReadonlySet<string> },
): { ok: true; spec: VerifierSpec } | { ok: false; issues: SpecIssue[] } {
  const c = new Collector();
  if (!isObj(raw)) {
    c.add('', 'spec must be an object');
    return { ok: false, issues: c.issues };
  }
  if (raw.version !== undefined && raw.version !== 1) c.add('version', 'must be 1');
  const checksRaw = raw.checks === undefined ? [] : raw.checks;
  const rubricRaw = raw.rubric === undefined ? [] : raw.rubric;
  const seen = new Set<string>();
  const checks: ExecutableCheck[] = [];
  const rubric: RubricItem[] = [];
  if (!Array.isArray(checksRaw)) c.add('checks', 'must be an array');
  else if (checksRaw.length > MAX_CHECKS) c.add('checks', `at most ${MAX_CHECKS} checks`);
  else {
    checksRaw.forEach((r, i) => {
      const ck = readCheck(r, `checks[${i}]`, c, seen, opts.configuredDrivers);
      if (ck) checks.push(ck);
    });
  }
  if (!Array.isArray(rubricRaw)) c.add('rubric', 'must be an array');
  else if (rubricRaw.length > MAX_RUBRIC) c.add('rubric', `at most ${MAX_RUBRIC} rubric items`);
  else {
    rubricRaw.forEach((r, i) => {
      const it = readRubricItem(r, `rubric[${i}]`, c, seen);
      if (it) rubric.push(it);
    });
  }
  if (
    Array.isArray(checksRaw) &&
    Array.isArray(rubricRaw) &&
    checksRaw.length + rubricRaw.length === 0
  ) {
    c.add('checks', 'needs at least one check or one rubric item');
  }
  let threshold = DEFAULT_THRESHOLD;
  if (raw.threshold !== undefined) {
    const t = readFinite(raw.threshold, 'threshold', c);
    if (t !== null) {
      if (t <= 0 || t > 1) c.add('threshold', 'must be greater than 0 and at most 1');
      else threshold = t;
    }
  }
  if (c.issues.length > 0) return { ok: false, issues: c.issues };
  return { ok: true, spec: normalizeSpec({ version: 1, checks, rubric, threshold }) };
}

/** Why a create carrying a spec is refused; each surface maps these to its own error shape. */
export type CreatorSpecRefusal =
  | { code: 'verifier_off'; message: string }
  | { code: 'conflict'; message: string }
  | { code: 'invalid'; message: string; issues: SpecIssue[] };

/** Why a goal would run unverified under `optional` mode (`needsApproval`'s skip rules, minus `verify: false`). */
export type CreatorSkipReason = 'small' | 'origin';

/** What the skip rules read of a goal about to be created; the one shape every create surface passes. */
export interface CreatorGoalLimits {
  origin: string;
  maxAttempts?: number | undefined;
  maxCostUsd?: number | null | undefined;
}

/**
 * The one owner of the `small` and `origin` skip rules: `needsApproval` (verifier.ts) applies it to a stored goal
 * and the create surfaces ask it before accepting a creator spec. `optional` mode only; an unset `maxAttempts`
 * is the store default (3), so it never counts as 1. Pinned by creator-spec.test.ts "creatorSkipReason ...".
 */
export function creatorSkipReason(
  s: {
    mode: 'off' | 'optional' | 'required';
    smallGoalUsd: number;
    skipOrigins: ReadonlySet<string>;
  },
  g: CreatorGoalLimits,
): CreatorSkipReason | null {
  if (s.mode !== 'optional') return null;
  if (g.maxAttempts === 1 && g.maxCostUsd != null && g.maxCostUsd <= s.smallGoalUsd) return 'small';
  if (s.skipOrigins.has(g.origin)) return 'origin';
  return null;
}

/** Whether the verifier applies to a personality's goals: mode on and the personality listed (or `all`). */
export function verifierApplies(
  s: { mode: 'off' | 'optional' | 'required'; personalities: 'all' | ReadonlySet<string> },
  personalityId: string,
): boolean {
  return s.mode !== 'off' && (s.personalities === 'all' || s.personalities.has(personalityId));
}

/**
 * The one gate for a spec a creator supplies at goal creation (web form, `ethos goals create
 * --checks`, `goal_create`). A create is refused whole, never trimmed: the verifier must apply
 * to the personality, the spec must not be combined with acceptance criteria or `verify: false`,
 * the goal must not hit a skip rule (`skip`, from `creatorSkipReason`; Q4: refuse, never silently drop),
 * and it must pass `validateCheckSpec`, the same validator a drafted spec goes through. Callers
 * save only the returned `spec`, never raw input. Enforced for each surface by
 * __tests__/creator-spec.test.ts, goal-create-verifier.test.ts (tool),
 * goals-create-verifier.test.ts (web-api) and goals-create-command.test.ts (CLI).
 */
export function checkCreatorSpec(
  raw: unknown,
  o: {
    configuredDrivers: ReadonlySet<string>;
    verifies: boolean;
    hasAcceptanceCriteria: boolean;
    verify: boolean | undefined;
    /** `creatorSkipReason` for the goal being created; set, the create is refused (it would run unverified). */
    skip?: CreatorSkipReason | null;
  },
): { ok: true; spec: VerifierSpec } | { ok: false; refusal: CreatorSpecRefusal } {
  if (!o.verifies) {
    return {
      ok: false,
      refusal: {
        code: 'verifier_off',
        message:
          'goal verification is off for this personality: set goals.verifier.mode to optional or required (and list the personality in goals.verifier.personalities)',
      },
    };
  }
  if (o.hasAcceptanceCriteria) {
    return {
      ok: false,
      refusal: {
        code: 'conflict',
        message: 'a goal carries either acceptance criteria or verifier checks, not both',
      },
    };
  }
  if (o.verify === false) {
    return {
      ok: false,
      refusal: {
        code: 'conflict',
        message: 'verifier checks cannot be combined with verify: false (skip verification)',
      },
    };
  }
  if (o.skip) {
    return {
      ok: false,
      refusal: {
        code: 'conflict',
        message:
          o.skip === 'small'
            ? 'this goal is small (one attempt, budget at or below goals.verifier.smallGoalUsd) and would skip verification, so its checks would never run: raise the budget or attempts'
            : 'goals from this origin skip verification (goals.verifier.skipOrigins), so its checks would never run',
      },
    };
  }
  const v = validateCheckSpec(raw, { configuredDrivers: o.configuredDrivers });
  if (!v.ok) {
    return {
      ok: false,
      refusal: { code: 'invalid', message: 'the verifier checks are invalid', issues: v.issues },
    };
  }
  return { ok: true, spec: v.spec };
}

/** Fills defaults on an already-valid spec. Pure; returns a new object. Idempotent. */
export function normalizeSpec(spec: VerifierSpec): VerifierSpec {
  return {
    version: 1,
    threshold: spec.threshold ?? DEFAULT_THRESHOLD,
    rubric: spec.rubric.map((r) => ({ ...r, evidence: [...r.evidence] })),
    checks: spec.checks.map(normalizeCheck),
  };
}

function normalizeCheck(c: ExecutableCheck): ExecutableCheck {
  const timeoutSec = c.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  switch (c.kind) {
    case 'test':
      return {
        ...c,
        timeoutSec,
        baseline: c.baseline ?? 'fail_to_pass',
        ...(c.report === 'junit' ? { minPassed: c.minPassed ?? 1 } : {}),
      };
    case 'command':
      return {
        ...c,
        timeoutSec,
        baseline: c.baseline ?? 'any',
        expectExit: c.expectExit ?? 0,
        network: c.network ?? 'none',
        workspace: c.workspace ?? 'snapshot',
      };
    default:
      return { ...c, timeoutSec, baseline: c.baseline ?? 'any' };
  }
}

/**
 * True when a `test` or `command` check is strong only through its baseline: `baseline: 'fail_to_pass'` and at
 * least one locked file, with no JUnit report and no output matcher to make it strong on its own. These checks
 * are the ones `captureBaseline` runs on the pre-change workspace (baseline.ts).
 */
export function provenByBaseline(c: ExecutableCheck): boolean {
  if (c.kind === 'test') return c.report !== 'junit' && failToPassLocked(c);
  if (c.kind === 'command') return !c.stdout && !c.stderr && failToPassLocked(c);
  return false;
}

const failToPassLocked = (c: { baseline?: string; lockFiles?: readonly string[] }): boolean =>
  c.baseline === 'fail_to_pass' && (c.lockFiles?.length ?? 0) > 0;

/**
 * Strong checks can fail for the right reason; weak ones mostly prove the command exited. A `test` or `command`
 * check is strong with a JUnit report (test), an output matcher (command), or `baseline: 'fail_to_pass'` plus a
 * locked test file: the locked test cannot be rewritten, and the baseline shows the check fails before the change.
 * `failedAtBaseline` is what the pre-change run showed (`captureBaseline`, baseline.ts): undefined before that run
 * exists (a draft under review, so the label is the draft's claim); false when the check passed, could not run or
 * never ran, which makes a check strong only through its baseline weak (`verifyLocked` passes it, verifier.ts).
 * Pinned by spec.test.ts "checkStrength" and verifier-baseline-run.test.ts.
 */
export function checkStrength(c: ExecutableCheck, failedAtBaseline?: boolean): CheckStrength {
  switch (c.kind) {
    case 'test':
      if (c.report === 'junit') return 'strong';
      return failToPassLocked(c) && failedAtBaseline !== false ? 'strong' : 'weak';
    case 'command':
      if (c.stdout || c.stderr) return 'strong';
      return failToPassLocked(c) && failedAtBaseline !== false ? 'strong' : 'weak';
    case 'file':
      return c.content ? 'strong' : 'weak';
    case 'http':
      return c.expectStatus === undefined ? 'weak' : 'strong';
    case 'sql':
      return 'strong';
  }
}
