import { describe, expect, it } from 'vitest';
import {
  detectTestInfraChanges,
  globMatches,
  packageJsonScriptDiffs,
  TEST_INFRA_GLOBS,
} from '../test-infra';

const detect = (
  changedPaths: string[],
  lockFiles: string[] = [],
  packageJsonScriptDiffs: Array<{ path: string; keys: string[] }> = [],
) => detectTestInfraChanges({ changedPaths, lockFiles, packageJsonScriptDiffs });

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
    expect(TEST_INFRA_GLOBS).toHaveLength(14);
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
  it('package.json dependency bump is not flagged; scripts.test change is', () => {
    expect(detect(['package.json'])).toEqual([]);
    expect(detect(['package.json'], [], [{ path: 'package.json', keys: ['build'] }])).toEqual([]);
    expect(
      detect(
        ['package.json'],
        [],
        [{ path: 'package.json', keys: ['test:unit', 'build', 'pretest'] }],
      ),
    ).toEqual(['package.json test script changed: package.json (pretest, test:unit)']);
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
  it('non-canonical package.json diff path fails closed', () => {
    expect(detect([], [], [{ path: '/abs/package.json', keys: ['test'] }])).toEqual([
      'non-canonical path: /abs/package.json',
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

describe('package.json script diffs', () => {
  const diff = (lines: string[]) =>
    `diff --git a/package.json b/package.json\n${lines.join('\n')}\n`;
  const cur = (scripts: Record<string, string>) =>
    new Map([['package.json', JSON.stringify({ scripts, devDependencies: { vitest: '1' } })]]);
  const run = (diffText: string, scripts: Record<string, string>, paths = ['package.json']) =>
    packageJsonScriptDiffs({ changedPaths: paths, diffText, current: cur(scripts) });

  it('a changed test script is reported', () => {
    expect(
      run(diff(['-    "test": "vitest run",', '+    "test": "true",']), { test: 'true' }),
    ).toEqual([{ path: 'package.json', keys: ['test', 'test'] }]);
  });
  it('a removed test script is reported', () => {
    expect(run(diff(['-    "test": "vitest run",']), {})).toEqual([
      { path: 'package.json', keys: ['test'] },
    ]);
  });
  it('an added dependency or non-test script is not', () => {
    expect(
      run(diff(['+    "left-pad": "1.0.0",', '+    "build": "tsc",']), { build: 'tsc' }),
    ).toEqual([]);
    // a dependency whose name mentions test is not a script of the current file
    expect(run(diff(['+    "vitest": "1.0.0",']), { build: 'tsc' })).toEqual([]);
  });
  it('without a diff block it falls back to the current test scripts (fail-closed)', () => {
    expect(run('', { test: 'true', build: 'tsc' })).toEqual([
      { path: 'package.json', keys: ['test'] },
    ]);
    expect(run('', { build: 'tsc' })).toEqual([]);
  });
  it('only package.json paths are considered, nested too', () => {
    expect(run(diff(['+    "test": "x",']), { test: 'x' }, ['src/a.ts'])).toEqual([]);
    const nested = packageJsonScriptDiffs({
      changedPaths: ['web/package.json'],
      diffText: '',
      current: new Map([['web/package.json', '{"scripts":{"test:unit":"x"}}']]),
    });
    expect(nested).toEqual([{ path: 'web/package.json', keys: ['test:unit'] }]);
  });
});
