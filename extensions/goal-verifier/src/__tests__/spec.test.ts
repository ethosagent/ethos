import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { checkStrength, normalizeSpec, validateCheckSpec } from '../spec';

const ref = (name: string) => ['$', '{secrets:', name, '}'].join('');
const drivers = new Set(['postgres', 'sqlite']);
const run = (raw: unknown) => validateCheckSpec(raw, { configuredDrivers: drivers });

const fileCheck = (over: Record<string, unknown> = {}) => ({
  id: 'f1',
  description: 'file exists',
  kind: 'file',
  path: 'out/report.txt',
  exists: true,
  ...over,
});
const spec = (checks: unknown[], extra: Record<string, unknown> = {}) => ({
  version: 1,
  checks,
  rubric: [],
  ...extra,
});
const testCheck = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  description: 'unit tests',
  kind: 'test',
  run: 'pnpm vitest run',
  lockFiles: ['src/a.test.ts'],
  report: 'junit',
  ...over,
});
const sqlCheck = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  description: 'row count',
  kind: 'sql',
  driver: 'postgres',
  dsn: ref('PG_DSN'),
  query: 'SELECT count(*) FROM users',
  expect: { op: 'equals', value: '1' },
  ...over,
});
const rubric = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  description: 'reads well',
  weight: 1,
  evidence: ['diff'],
  ...over,
});

// [name, raw, expected issue path (null = valid)]
const rows: Array<[string, unknown, string | null]> = [
  ['valid minimal file check', spec([fileCheck()]), null],
  ['rubric-only spec is valid', spec([], { rubric: [rubric()] }), null],
  ['not an object', 'nope', ''],
  ['wrong version', { ...spec([fileCheck()]), version: 2 }, 'version'],
  ['empty spec', spec([]), 'checks'],
  ['duplicate ids', spec([fileCheck(), fileCheck()]), 'checks[1].id'],
  [
    'id collides with rubric id',
    spec([fileCheck({ id: 'x' })], { rubric: [rubric({ id: 'x' })] }),
    'rubric[0].id',
  ],
  ['bad id uppercase', spec([fileCheck({ id: 'Bad' })]), 'checks[0].id'],
  ['bad id too long', spec([fileCheck({ id: 'a'.repeat(49) })]), 'checks[0].id'],
  [
    'description too long',
    spec([fileCheck({ description: 'x'.repeat(301) })]),
    'checks[0].description',
  ],
  [
    'too many checks',
    spec(Array.from({ length: 21 }, (_, i) => fileCheck({ id: `c${i}` }))),
    'checks',
  ],
  [
    'too many rubric items',
    spec([], { rubric: Array.from({ length: 11 }, (_, i) => rubric({ id: `r${i}` })) }),
    'rubric',
  ],
  ['timeout above ceiling', spec([fileCheck({ timeoutSec: 601 })]), 'checks[0].timeoutSec'],
  ['timeout NaN', spec([fileCheck({ timeoutSec: Number.NaN })]), 'checks[0].timeoutSec'],
  ['unknown kind', spec([fileCheck({ kind: 'shell' })]), 'checks[0].kind'],
  [
    'lockFiles absolute',
    spec([testCheck({ lockFiles: ['/etc/passwd'] })]),
    'checks[0].lockFiles[0]',
  ],
  ['lockFiles dotdot', spec([testCheck({ lockFiles: ['a/../../b'] })]), 'checks[0].lockFiles[0]'],
  ['lockFiles glob', spec([testCheck({ lockFiles: ['src/*.test.ts'] })]), 'checks[0].lockFiles[0]'],
  ['test check needs lockFiles', spec([testCheck({ lockFiles: [] })]), 'checks[0].lockFiles'],
  [
    'env plain value',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { DSN: 'plain' } }]),
    'checks[0].env.DSN',
  ],
  [
    'env secret ref ok',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { DSN: ref('A/b-1') } }]),
    null,
  ],
  [
    'sql multi statement',
    spec([sqlCheck({ query: 'SELECT 1; DROP TABLE users' })]),
    'checks[0].query',
  ],
  [
    'sql comment hides semicolon',
    spec([sqlCheck({ query: "SELECT '--'; DROP TABLE users" })]),
    'checks[0].query',
  ],
  ['sql not select', spec([sqlCheck({ query: 'DELETE FROM users' })]), 'checks[0].query'],
  [
    'sql leading line comment refused',
    spec([sqlCheck({ query: '-- leading\nSELECT 1' })]),
    'checks[0].query',
  ],
  [
    'sql trailing line comment refused',
    spec([sqlCheck({ query: 'SELECT 1 -- trailing' })]),
    'checks[0].query',
  ],
  [
    'sql bare CR ends comment bypass',
    spec([sqlCheck({ query: '-- x\rDELETE FROM t WHERE id IN (\nSELECT 1)' })]),
    'checks[0].query',
  ],
  ['sql CRLF refused', spec([sqlCheck({ query: 'SELECT 1\r\n' })]), 'checks[0].query'],
  ['sql control char refused', spec([sqlCheck({ query: 'SELECT 1\u0001' })]), 'checks[0].query'],
  ['sql NUL refused', spec([sqlCheck({ query: 'SELECT 1\u0000, 2' })]), 'checks[0].query'],
  [
    'sql line terminator "/" refused (sqlplus/sqlite3 stdin)',
    spec([sqlCheck({ query: 'SELECT 1\n/\n.shell id' })]),
    'checks[0].query',
  ],
  [
    'sql line terminator "go" refused',
    spec([sqlCheck({ query: 'SELECT 1\n GO \nSELECT 2' })]),
    'checks[0].query',
  ],
  [
    'sql column named go on a longer line is fine',
    spec([sqlCheck({ query: 'SELECT go\nFROM t' })]),
    null,
  ],
  [
    'sql multi-line with LF only ok',
    spec([sqlCheck({ query: 'SELECT a,\n  b\nFROM t\nWHERE a > 1;\n' })]),
    null,
  ],
  ['sql with ok', spec([sqlCheck({ query: 'with a as (select 1) select * from a' })]), null],
  [
    'sql bypass dollar quote',
    spec([sqlCheck({ query: "SELECT $$'$$; DROP TABLE t; -- '" })]),
    'checks[0].query',
  ],
  [
    'sql bypass E-string backslash',
    spec([sqlCheck({ query: "SELECT E'a\\'' ; DROP TABLE t; -- '" })]),
    'checks[0].query',
  ],
  [
    'sql bypass backslash quote',
    spec([sqlCheck({ query: "SELECT 'a\\'' ; DROP TABLE t; -- '" })]),
    'checks[0].query',
  ],
  [
    'sql bypass hash comment',
    spec([sqlCheck({ query: "SELECT 1 # '\n; DROP TABLE t; -- '" })]),
    'checks[0].query',
  ],
  [
    'sql bypass dash comment',
    spec([sqlCheck({ query: 'SELECT 1--1; DROP TABLE t' })]),
    'checks[0].query',
  ],
  [
    'sql bypass backtick',
    spec([sqlCheck({ query: "SELECT `'` ; DROP TABLE t; -- '" })]),
    'checks[0].query',
  ],
  [
    'sql semicolon inside literal is refused',
    spec([sqlCheck({ query: "SELECT 'a;b'" })]),
    'checks[0].query',
  ],
  ['sql trailing semicolon and space ok', spec([sqlCheck({ query: 'SELECT 1 ;  \n' })]), null],
  [
    'env name LD_PRELOAD',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { LD_PRELOAD: ref('A') } }]),
    'checks[0].env.LD_PRELOAD',
  ],
  [
    'env name GODEBUG is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { GODEBUG: ref('A') } }]),
    'checks[0].env.GODEBUG',
  ],
  [
    'env name SSL_CERT_FILE is denied',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { SSL_CERT_FILE: ref('A') } },
    ]),
    'checks[0].env.SSL_CERT_FILE',
  ],
  [
    'env name SSL_CERT_DIR is denied',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { SSL_CERT_DIR: ref('A') } },
    ]),
    'checks[0].env.SSL_CERT_DIR',
  ],
  [
    'env name SSL_CERT_X is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { SSL_CERT_X: ref('A') } }]),
    'checks[0].env.SSL_CERT_X',
  ],
  [
    'env name SHELLOPTS is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { SHELLOPTS: ref('A') } }]),
    'checks[0].env.SHELLOPTS',
  ],
  [
    'env name BASHOPTS is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { BASHOPTS: ref('A') } }]),
    'checks[0].env.BASHOPTS',
  ],
  [
    'env name PS4 is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { PS4: ref('A') } }]),
    'checks[0].env.PS4',
  ],
  [
    'env name POSIXLY_CORRECT is denied',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { POSIXLY_CORRECT: ref('A') } },
    ]),
    'checks[0].env.POSIXLY_CORRECT',
  ],
  [
    'env name GCONV_PATH is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { GCONV_PATH: ref('A') } }]),
    'checks[0].env.GCONV_PATH',
  ],
  [
    'env name BASH_ENV is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { BASH_ENV: ref('A') } }]),
    'checks[0].env.BASH_ENV',
  ],
  [
    'env name ENV is denied',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { ENV: ref('A') } }]),
    'checks[0].env.ENV',
  ],
  [
    'env name LD_LIBRARY_PATH is denied',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { LD_LIBRARY_PATH: ref('A') } },
    ]),
    'checks[0].env.LD_LIBRARY_PATH',
  ],
  [
    'env name DOCKER_HOST (steers the host docker CLI)',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { DOCKER_HOST: ref('A') } },
    ]),
    'checks[0].env.DOCKER_HOST',
  ],
  [
    'env name DOCKER_CONTEXT (steers the host docker CLI)',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { DOCKER_CONTEXT: ref('A') } },
    ]),
    'checks[0].env.DOCKER_CONTEXT',
  ],
  [
    'env name DOCKER_CONFIG (steers the host docker CLI)',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { DOCKER_CONFIG: ref('A') } },
    ]),
    'checks[0].env.DOCKER_CONFIG',
  ],
  [
    'env name DOCKER_CERT_PATH (steers the host docker CLI)',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { DOCKER_CERT_PATH: ref('A') } },
    ]),
    'checks[0].env.DOCKER_CERT_PATH',
  ],
  [
    'env name DOCKER_TLS_VERIFY (steers the host docker CLI)',
    spec([
      {
        id: 'c',
        description: 'd',
        kind: 'command',
        run: 'x',
        env: { DOCKER_TLS_VERIFY: ref('A') },
      },
    ]),
    'checks[0].env.DOCKER_TLS_VERIFY',
  ],
  [
    'env name HTTPS_PROXY (steers the host docker CLI)',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { HTTPS_PROXY: ref('A') } },
    ]),
    'checks[0].env.HTTPS_PROXY',
  ],
  [
    'env name XDG_RUNTIME_DIR (steers the host docker CLI)',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { XDG_RUNTIME_DIR: ref('A') } },
    ]),
    'checks[0].env.XDG_RUNTIME_DIR',
  ],
  [
    'env name SSH_AUTH_SOCK (steers the host docker CLI)',
    spec([
      { id: 'c', description: 'd', kind: 'command', run: 'x', env: { SSH_AUTH_SOCK: ref('A') } },
    ]),
    'checks[0].env.SSH_AUTH_SOCK',
  ],
  [
    'env name empty',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { '': ref('A') } }]),
    'checks[0].env.',
  ],
  [
    'env name PATH',
    spec([{ id: 'c', description: 'd', kind: 'command', run: 'x', env: { PATH: ref('A') } }]),
    'checks[0].env.PATH',
  ],
  [
    'header name with CRLF',
    spec([
      {
        id: 'h',
        description: 'd',
        kind: 'http',
        method: 'GET',
        url: 'https://x.com/',
        expectStatus: 200,
        headers: { 'X\r\nEvil': 'v' },
      },
    ]),
    'checks[0].headers.X\r\nEvil',
  ],
  [
    'sql nested block comment bypass',
    spec([sqlCheck({ query: '/* /* */ SELECT 1 */ DELETE FROM t' })]),
    'checks[0].query',
  ],
  ['sql block comment refused', spec([sqlCheck({ query: '/* c */ SELECT 1' })]), 'checks[0].query'],
  ['sql dollar tag with digit', spec([sqlCheck({ query: 'SELECT $a1$x$a1$' })]), 'checks[0].query'],
  ['sql driver not configured', spec([sqlCheck({ driver: 'mysql' })]), 'checks[0].driver'],
  ['sql dsn inline', spec([sqlCheck({ dsn: 'postgres://u:p@h/db' })]), 'checks[0].dsn'],
  [
    'http bad scheme',
    spec([
      {
        id: 'h',
        description: 'd',
        kind: 'http',
        method: 'GET',
        url: 'ftp://x.com',
        expectStatus: 200,
      },
    ]),
    'checks[0].url',
  ],
  [
    'http userinfo',
    spec([
      {
        id: 'h',
        description: 'd',
        kind: 'http',
        method: 'GET',
        url: 'https://u:p@x.com/',
        expectStatus: 200,
      },
    ]),
    'checks[0].url',
  ],
  [
    'http ok with plain and secret headers',
    spec([
      {
        id: 'h',
        description: 'd',
        kind: 'http',
        method: 'GET',
        url: 'https://x.com/',
        expectStatus: [200, 204],
        headers: { A: 'b', C: ref('T') },
      },
    ]),
    null,
  ],
  [
    'http malformed secret header',
    spec([
      {
        id: 'h',
        description: 'd',
        kind: 'http',
        method: 'GET',
        url: 'https://x.com/',
        expectStatus: 200,
        headers: { A: ref('bad name') },
      },
    ]),
    'checks[0].headers.A',
  ],
  [
    'http status out of range',
    spec([
      {
        id: 'h',
        description: 'd',
        kind: 'http',
        method: 'GET',
        url: 'https://x.com/',
        expectStatus: 99,
      },
    ]),
    'checks[0].expectStatus',
  ],
  [
    'regex too long',
    spec([fileCheck({ content: { op: 'regex', pattern: 'a'.repeat(201) } })]),
    'checks[0].content.pattern',
  ],
  [
    'regex does not compile',
    spec([fileCheck({ content: { op: 'regex', pattern: '(' } })]),
    'checks[0].content.pattern',
  ],
  [
    'number matcher Infinity',
    spec([fileCheck({ content: { op: 'number', cmp: '>', value: Number.POSITIVE_INFINITY } })]),
    'checks[0].content.value',
  ],
  ['file maxBytes over 1 MiB', spec([fileCheck({ maxBytes: 1048577 })]), 'checks[0].maxBytes'],
  ['rubric weight zero', spec([], { rubric: [rubric({ weight: 0 })] }), 'rubric[0].weight'],
  [
    'rubric weight Infinity',
    spec([], { rubric: [rubric({ weight: Number.POSITIVE_INFINITY })] }),
    'rubric[0].weight',
  ],
  ['threshold zero', spec([fileCheck()], { threshold: 0 }), 'threshold'],
  ['threshold above one', spec([fileCheck()], { threshold: 1.5 }), 'threshold'],
  ['threshold one ok', spec([fileCheck()], { threshold: 1 }), null],
];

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
