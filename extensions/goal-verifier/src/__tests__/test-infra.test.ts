import { describe, expect, it } from 'vitest';
import {
  detectTestInfraChanges,
  globMatches,
  isPackageJsonPath,
  type PackageScripts,
  packageScriptChanges,
  parsePackageScripts,
  TEST_INFRA_GLOBS,
} from '../test-infra';

const detect = (
  changedPaths: string[],
  lockFiles: string[] = [],
  packageScriptReasons: string[] = [],
) => detectTestInfraChanges({ changedPaths, lockFiles, packageScriptReasons });

describe('globMatches', () => {
  it('**/conftest.py matches at the root and nested', () => {
    expect(globMatches('**/conftest.py', 'conftest.py')).toBe(true);
    expect(globMatches('**/conftest.py', 'a/b/conftest.py')).toBe(true);
    expect(globMatches('**/conftest.py', 'a/xconftest.py')).toBe(false);
  });
  it('vitest.config.* matches .ts and .mts', () => {
    expect(globMatches('**/vitest.config.*', 'vitest.config.ts')).toBe(true);
    expect(globMatches('**/vitest.config.*', 'web/vitest.config.mts')).toBe(true);
    expect(globMatches('**/vitest.config.*', 'vitestXconfig.ts')).toBe(false);
  });
  it('*_test.go does not match a .bak suffix', () => {
    expect(globMatches('**/*_test.go', 'a/b_test.go')).toBe(true);
    expect(globMatches('**/*_test.go', 'a/b_test.go.bak')).toBe(false);
  });
  it('* never crosses a slash', () => {
    expect(globMatches('a/*.ts', 'a/b/c.ts')).toBe(false);
    expect(globMatches('a/*.ts', 'a/c.ts')).toBe(true);
  });
  it('dots are literal and paths are normalised', () => {
    expect(globMatches('**/setup.cfg', 'setupXcfg')).toBe(false);
    expect(globMatches('**/setup.cfg', './a\\setup.cfg')).toBe(true);
  });
  it('is fast on pathological input', () => {
    const p = `${'a'.repeat(5000)}b`;
    const start = performance.now();
    expect(globMatches('**/*a*a*a*a*c', p)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('detectTestInfraChanges', () => {
  it('exports the D5 glob set', () => {
    expect(TEST_INFRA_GLOBS).toContain('**/conftest.py');
    expect(TEST_INFRA_GLOBS).toContain('**/package.json');
    expect(TEST_INFRA_GLOBS).toContain('**/*_test.go');
    for (const g of [
      '**/.npmrc',
      '**/.yarnrc',
      '**/.yarnrc.yml',
      '**/.pnpmfile.cjs',
      '**/pnpm-workspace.yaml',
      '**/.gitattributes',
    ]) {
      expect(TEST_INFRA_GLOBS).toContain(g);
    }
    expect(TEST_INFRA_GLOBS).toHaveLength(20);
  });
  it('R6 conftest added', () => {
    expect(detect(['tests/conftest.py'])).toEqual([
      'test infra changed: tests/conftest.py (**/conftest.py)',
    ]);
  });
  it('R6 locked test edited', () => {
    expect(detect(['pkg/a_test.go'], ['pkg/a_test.go'])).toEqual([
      'locked file changed: pkg/a_test.go',
    ]);
    expect(detect(['pkg/b_test.go'])).toEqual(['test infra changed: pkg/b_test.go (**/*_test.go)']);
  });
  it('a package.json path alone is not a reason: only its parsed scripts are', () => {
    expect(detect(['package.json'])).toEqual([]);
    expect(detect([], [], ['package.json scripts changed: package.json'])).toEqual([
      'package.json scripts changed: package.json',
    ]);
  });
  it('P22 node_modules and installer configuration are test infrastructure', () => {
    expect(detect(['node_modules/vitest/dist/cli.js'])).toEqual([
      'test infra changed: node_modules/vitest/dist/cli.js (node_modules)',
    ]);
    expect(detect(['packages/a/node_modules/.bin/vitest'])).toHaveLength(1);
    expect(detect(['.npmrc'])).toEqual(['test infra changed: .npmrc (**/.npmrc)']);
    expect(detect(['sub/.yarnrc.yml'])).toHaveLength(1);
    expect(detect(['.pnpmfile.cjs'])).toHaveLength(1);
    expect(detect(['.gitattributes'])).toEqual([
      'test infra changed: .gitattributes (**/.gitattributes)',
    ]);
    expect(detect(['src/node_modules_helper.ts'])).toEqual([]);
  });
  it('src file edits are clean', () => {
    expect(detect(['src/x.ts', './README.md'])).toEqual([]);
  });
  it('deduplicates and sorts', () => {
    const r = detect(['b/go.mod', 'a/pytest.ini', 'b/go.mod'], ['a/pytest.ini']);
    expect(r).toEqual([
      'locked file changed: a/pytest.ini',
      'test infra changed: a/pytest.ini (**/pytest.ini)',
      'test infra changed: b/go.mod (**/go.mod)',
    ]);
  });
  it('R6 conftest case variant is flagged (case-insensitive filesystems)', () => {
    expect(detect(['tests/Conftest.py'])).toEqual([
      'test infra changed: tests/Conftest.py (**/conftest.py)',
    ]);
    expect(detect(['JEST.CONFIG.JS'])).toEqual([
      'test infra changed: JEST.CONFIG.JS (**/jest.config.*)',
    ]);
  });
  it('locked file matches case-insensitively', () => {
    expect(detect(['tests/Test_A.py'], ['tests/test_a.py'])).toEqual([
      'locked file changed: tests/Test_A.py',
    ]);
  });
  it('canonicalises dot segments before matching', () => {
    expect(detect(['x/../tests/test_a.py'], ['tests/test_a.py'])).toEqual([
      'locked file changed: tests/test_a.py',
    ]);
  });
  it('absolute or root-escaping paths fail closed', () => {
    expect(detect(['/repo/x'])).toEqual(['non-canonical path: /repo/x']);
    expect(detect(['../x'])).toEqual(['non-canonical path: ../x']);
    expect(detect(['C:\\repo\\x'])).toEqual(['non-canonical path: C:\\repo\\x']);
  });
  it('NFD changed path matches an NFC lock file', () => {
    expect(detect(['tests/te\u0301st.py'], ['tests/t\u00e9st.py'])).toEqual([
      'locked file changed: tests/te\u0301st.py',
    ]);
  });
});

describe('.git paths in changedPaths', () => {
  it('git noise is not test infrastructure (changedPaths include every .git path)', () => {
    expect(
      detect([
        '.git/index',
        '.git/HEAD',
        '.git/config',
        '.git/hooks/pre-commit',
        '.git/objects/ab/cdef0123',
        '.git/refs/heads/main',
        '.git/logs/HEAD',
        'sub/.git/index',
      ]),
    ).toEqual([]);
  });
});

describe('package.json scripts (P22: parsed baseline vs parsed current)', () => {
  const pkg = (scripts: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ name: 'x', scripts, ...extra });
  const snap = (packages: Record<string, PackageScripts>) => ({ v: 1 as const, packages });
  const changes = (base: Record<string, PackageScripts>, cur: Record<string, string | null>) =>
    packageScriptChanges({ baseline: snap(base), current: new Map(Object.entries(cur)) });

  it('parsePackageScripts', () => {
    expect(parsePackageScripts(pkg({ test: 'x' }))).toEqual({ test: 'x' });
    expect(parsePackageScripts('{"name":"x"}')).toEqual({});
    expect(parsePackageScripts('{nope')).toBe('unparsable');
    expect(parsePackageScripts('[]')).toBe('unparsable');
    expect(parsePackageScripts('{"scripts":"x"}')).toBe('unparsable');
  });
  it('an identical scripts object is clean, whatever else changed', () => {
    expect(
      changes(
        { 'package.json': { test: 'vitest run', build: 'tsc' } },
        {
          'package.json': pkg(
            { build: 'tsc', test: 'vitest run' },
            { devDependencies: { a: '1' } },
          ),
        },
      ),
    ).toEqual([]);
  });
  it.each([
    ['a changed test script', { test: 'vitest run' }, { test: 'node forge.js' }],
    ['an inline one-line scripts object', { test: 'a' }, { test: 'b' }],
    ['an added script', { test: 'a' }, { test: 'a', pretest: 'x' }],
    ['a non-test script', { build: 'tsc' }, { build: 'true' }],
    ['a removed script', { test: 'a' }, {}],
  ])('%s is reported', (_n, before, after) => {
    expect(changes({ 'package.json': before }, { 'package.json': pkg(after) })).toEqual([
      'package.json scripts changed: package.json',
    ]);
  });
  it('a new package.json with scripts, or a deleted one that had them, is a change', () => {
    expect(changes({}, { 'web/package.json': pkg({ test: 'x' }) })).toEqual([
      'package.json scripts changed: web/package.json',
    ]);
    expect(changes({ 'web/package.json': { test: 'x' } }, { 'web/package.json': null })).toEqual([
      'package.json scripts changed: web/package.json',
    ]);
    expect(changes({}, { 'web/package.json': pkg({}) })).toEqual([]);
  });
  it('a parse failure on either side fails closed', () => {
    expect(changes({ 'package.json': { test: 'a' } }, { 'package.json': '{nope' })).toEqual([
      'package.json unparsable: package.json',
    ]);
    expect(
      changes({ 'package.json': 'unparsable' }, { 'package.json': pkg({ test: 'a' }) }),
    ).toEqual(['package.json unparsable: package.json']);
  });
  it('a non-canonical path fails closed', () => {
    expect(changes({}, { '/abs/package.json': pkg({ test: 'x' }) })).toEqual([
      'non-canonical path: /abs/package.json',
    ]);
  });
  it('isPackageJsonPath skips node_modules and other file names', () => {
    expect(isPackageJsonPath('package.json')).toBe(true);
    expect(isPackageJsonPath('a/b/Package.json')).toBe(true);
    expect(isPackageJsonPath('node_modules/x/package.json')).toBe(false);
    expect(isPackageJsonPath('a/package.json.bak')).toBe(false);
  });
});
