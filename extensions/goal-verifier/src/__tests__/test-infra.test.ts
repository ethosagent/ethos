import { describe, expect, it } from 'vitest';
import {
  DEPS_GLOBS,
  detectTestInfraChanges,
  globMatches,
  type InfraReason,
  isPackageJsonPath,
  type PackageManifest,
  packageManifestChanges,
  parsePackageManifest,
  RUNNER_GLOBS,
  resolveLinkTarget,
  TEST_INFRA_GLOBS,
  TEST_INFRA_SEGMENTS,
} from '../test-infra';

const detectAll = (
  changedPaths: string[],
  lockFiles: string[] = [],
  packageReasons: InfraReason[] = [],
) => detectTestInfraChanges({ changedPaths, lockFiles, packageReasons });
const detect = (changedPaths: string[], lockFiles: string[] = [], packageReasons: string[] = []) =>
  detectAll(
    changedPaths,
    lockFiles,
    packageReasons.map((text) => ({ class: 'runner', text })),
  ).map((r) => r.text);

describe('reason classes', () => {
  it('locked, non-canonical, deps and runner', () => {
    expect(
      detectAll(['pkg/a_test.go', '../x', 'pnpm-lock.yaml', 'vitest.config.ts'], ['pkg/a_test.go']),
    ).toEqual([
      { class: 'locked', text: 'locked file changed: pkg/a_test.go' },
      { class: 'noncanonical', text: 'non-canonical path: ../x' },
      { class: 'deps', text: 'test infra changed: pnpm-lock.yaml (**/pnpm-lock.yaml)' },
      { class: 'runner', text: 'test infra changed: vitest.config.ts (**/vitest.config.*)' },
    ]);
  });
  it('DEPS_GLOBS and RUNNER_GLOBS split TEST_INFRA_GLOBS', () => {
    expect([...DEPS_GLOBS, ...RUNNER_GLOBS].sort()).toEqual([...TEST_INFRA_GLOBS].sort());
    for (const p of ['go.mod', 'requirements.txt', 'Pipfile', 'Cargo.lock', 'yarn.lock']) {
      expect(detectAll([p])[0]?.class, p).toBe('deps');
    }
    for (const p of ['.npmrc', 'conftest.py', 'node_modules/x/a.js', 'go.work', 'x/evil.pth']) {
      expect(detectAll([p])[0]?.class, p).toBe('runner');
    }
  });
  const base = (o: Record<string, unknown>) => ({
    v: 2 as const,
    packages: { 'package.json': parsePackageManifest(JSON.stringify(o)) },
  });
  const change = (before: Record<string, unknown>, after: Record<string, unknown>) =>
    packageManifestChanges({
      baseline: base(before),
      current: new Map([['package.json', JSON.stringify(after)]]),
    });
  it('a dependency-only package.json change is deps and names its keys', () => {
    expect(
      change({ dependencies: { a: '1' } }, { dependencies: { a: '2' }, engines: { node: '24' } }),
    ).toEqual([
      { class: 'deps', text: 'package.json changed: package.json (dependencies, engines)' },
    ]);
  });
  it('scripts.test is runner and is named per script', () => {
    expect(
      change(
        { scripts: { test: 'vitest run', build: 'tsc' }, dependencies: { a: '1' } },
        { scripts: { test: 'node forge.js', build: 'tsc' }, dependencies: { a: '2' } },
      ),
    ).toEqual([
      { class: 'runner', text: 'package.json changed: package.json (dependencies, scripts.test)' },
    ]);
  });
  it('a null value differs from an absent key', () => {
    expect(change({}, { jest: null })).toEqual([
      { class: 'runner', text: 'package.json changed: package.json (jest)' },
    ]);
  });
});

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
    expect(TEST_INFRA_GLOBS).toHaveLength(48);
    expect(TEST_INFRA_SEGMENTS).toEqual([
      'node_modules',
      '.yarn',
      'vendor',
      'site-packages',
      'dist-packages',
      '__pycache__',
    ]);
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
  // P27: one pin per new glob family.
  it.each([
    ['vite.config.ts', '**/vite.config.*'],
    ['web/vite.config.mjs', '**/vite.config.*'],
    ['vitest.setup.ts', '**/vitest.setup.*'],
    ['setupTests.ts', '**/setupTests.*'],
    ['jest.setup.js', '**/jest.setup.*'],
    ['babel.config.cjs', '**/babel.config.*'],
    ['.babelrc', '**/.babelrc*'],
    ['.babelrc.json', '**/.babelrc*'],
    ['pnpm-lock.yaml', '**/pnpm-lock.yaml'],
    ['a/package-lock.json', '**/package-lock.json'],
    ['npm-shrinkwrap.json', '**/npm-shrinkwrap.json'],
    ['yarn.lock', '**/yarn.lock'],
    ['bun.lockb', '**/bun.lockb'],
    ['bun.lock', '**/bun.lock'],
    ['poetry.lock', '**/poetry.lock'],
    ['Pipfile.lock', '**/Pipfile.lock'],
    ['uv.lock', '**/uv.lock'],
    ['go.sum', '**/go.sum'],
    ['Cargo.lock', '**/Cargo.lock'],
    ['.pnp.cjs', '**/.pnp.cjs'],
    ['.pnp.loader.mjs', '**/.pnp.loader.mjs'],
    ['go.work', '**/go.work'],
    ['go.work.sum', '**/go.work.sum'],
    ['pkg/evil.pth', '**/*.pth'],
    ['sitecustomize.py', '**/sitecustomize.py'],
    ['x/usercustomize.py', '**/usercustomize.py'],
    ['requirements.txt', '**/requirements*.txt'],
    ['api/requirements-dev.txt', '**/requirements*.txt'],
    ['Pipfile', '**/Pipfile'],
    ['.pnp.js', '**/.pnp.js'],
    ['ava.config.mjs', '**/ava.config.*'],
    ['.swcrc', '**/.swcrc'],
  ])('P27 %s matches %s', (path, glob) => {
    expect(TEST_INFRA_GLOBS).toContain(glob);
    expect(detect([path])).toEqual([`test infra changed: ${path} (${glob})`]);
  });
  it.each([
    ['.yarn/releases/yarn-4.cjs', '.yarn'],
    ['sub/.yarn/cache/x.zip', '.yarn'],
    ['vendor/github.com/a/b.go', 'vendor'],
    ['.venv/lib/python3.12/site-packages/pytest/__init__.py', 'site-packages'],
    ['usr/lib/python3/dist-packages/x.py', 'dist-packages'],
    ['tests/__pycache__/a.cpython-312.pyc', '__pycache__'],
  ])('P27 %s is flagged by the %s segment rule', (path, seg) => {
    expect(detect([path])).toEqual([`test infra changed: ${path} (${seg})`]);
  });
  it('P27 near-misses stay clean', () => {
    expect(
      detect(['src/vendored.ts', 'docs/yarn.lock.md', 'src/go.sum.ts', 'a/setupTestsHelper.ts']),
    ).toEqual([]);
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

describe('package.json whole manifest (P22, P27: parsed baseline vs parsed current)', () => {
  const pkg = (scripts: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ name: 'x', scripts, ...extra });
  /** Baselines are written as plain objects and stored the way capture stores them: parsed, canonical text. */
  const snap = (packages: Record<string, Record<string, unknown> | 'unparsable'>) => ({
    v: 2 as const,
    packages: Object.fromEntries(
      Object.entries(packages).map(([k, v]): [string, PackageManifest] => [
        k,
        v === 'unparsable' ? v : parsePackageManifest(JSON.stringify(v)),
      ]),
    ),
  });
  const changes = (
    base: Record<string, Record<string, unknown> | 'unparsable'>,
    cur: Record<string, string | null>,
  ) =>
    packageManifestChanges({ baseline: snap(base), current: new Map(Object.entries(cur)) }).map(
      (r) => r.text,
    );

  it('parsePackageManifest drops exactly the metadata allowlist', () => {
    const meta = {
      name: 'a',
      version: '1',
      description: 'd',
      author: 'x',
      contributors: [],
      license: 'MIT',
      keywords: [],
      repository: 'r',
      homepage: 'h',
      bugs: 'b',
      funding: 'f',
      private: true,
    };
    expect(parsePackageManifest(JSON.stringify(meta))).toBe('{}');
    expect(parsePackageManifest(pkg({ test: 'x' }, { version: '2' }))).toBe(
      '{"scripts":{"test":"x"}}',
    );
    expect(parsePackageManifest('{"name":"x","type":"module"}')).toBe('{"type":"module"}');
    // publishConfig.directory can redirect workspace links: not metadata
    expect(parsePackageManifest('{"publishConfig":{"directory":"d"}}')).toBe(
      '{"publishConfig":{"directory":"d"}}',
    );
    // a __proto__ key is an ordinary key
    expect(parsePackageManifest('{"__proto__":{"a":1}}')).toBe('{"__proto__":{"a":1}}');
    expect(parsePackageManifest('{nope')).toBe('unparsable');
    expect(parsePackageManifest('[]')).toBe('unparsable');
    expect(parsePackageManifest('null')).toBe('unparsable');
  });
  it('key order, at any depth, and metadata are not a change', () => {
    expect(
      changes(
        {
          'package.json': {
            scripts: { test: 'vitest run', build: 'tsc' },
            devDependencies: { a: '1', b: '2' },
          },
        },
        {
          'package.json': JSON.stringify({
            version: '9',
            devDependencies: { b: '2', a: '1' },
            scripts: { build: 'tsc', test: 'vitest run' },
          }),
        },
      ),
    ).toEqual([]);
  });
  it.each([
    [
      'a changed test script',
      { scripts: { test: 'vitest run' } },
      { scripts: { test: 'node forge.js' } },
      'scripts.test',
    ],
    [
      'an added script',
      { scripts: { test: 'a' } },
      { scripts: { test: 'a', pretest: 'x' } },
      'scripts.pretest',
    ],
    ['a removed script', { scripts: { test: 'a' } }, {}, 'scripts'],
    ['a jest key', {}, { jest: { reporters: ['x'] } }, 'jest'],
    [
      'a dependency version',
      { dependencies: { a: '1' } },
      { dependencies: { a: 'file:./x' } },
      'dependencies',
    ],
    [
      'a nested value',
      { pnpm: { overrides: { a: '1' } } },
      { pnpm: { overrides: { a: '2' } } },
      'pnpm',
    ],
    ['an array element', { workspaces: ['a'] }, { workspaces: ['a', 'b'] }, 'workspaces'],
    ['a type change', { main: 'a' }, { main: 'b' }, 'main'],
  ])('%s is reported', (_n, before, after, keys) => {
    expect(
      changes(
        { 'package.json': before },
        { 'package.json': JSON.stringify({ name: 'x', ...after }) },
      ),
    ).toEqual([`package.json changed: package.json (${keys})`]);
  });
  it('a new package.json with non-metadata keys, or a deleted one that had them, is a change', () => {
    expect(changes({}, { 'web/package.json': pkg({ test: 'x' }) })).toEqual([
      'package.json changed: web/package.json (scripts)',
    ]);
    expect(
      changes({ 'web/package.json': { scripts: { test: 'x' } } }, { 'web/package.json': null }),
    ).toEqual(['package.json changed: web/package.json (scripts)']);
    expect(changes({}, { 'web/package.json': '{"name":"w","version":"1"}' })).toEqual([]);
  });
  it('only the paths in `current` are compared: a baseline path nobody re-read is unchanged', () => {
    expect(changes({ 'a/package.json': { scripts: { test: 'x' } } }, {})).toEqual([]);
  });
  it('a parse failure on either side fails closed', () => {
    expect(
      changes({ 'package.json': { scripts: { test: 'a' } } }, { 'package.json': '{nope' }),
    ).toEqual(['package.json unparsable: package.json']);
    expect(
      changes({ 'package.json': 'unparsable' }, { 'package.json': pkg({ test: 'a' }) }),
    ).toEqual(['package.json unparsable: package.json']);
  });
  it('a changed __proto__ key is named like any other key', () => {
    expect(
      packageManifestChanges({
        baseline: {
          v: 2,
          packages: { 'package.json': parsePackageManifest('{"__proto__":{"a":1}}') },
        },
        current: new Map([['package.json', '{"__proto__": {"a": 2}}']]),
      }),
    ).toEqual([{ class: 'runner', text: 'package.json changed: package.json (__proto__)' }]);
  });
  it('a __proto__ key in an unchanged manifest is not a change', () => {
    expect(
      packageManifestChanges({
        baseline: {
          v: 2,
          packages: { 'package.json': parsePackageManifest('{"__proto__":{"a":1}}') },
        },
        current: new Map([['package.json', '{"__proto__": {"a": 1}}']]),
      }),
    ).toEqual([]);
  });
  it('resolveLinkTarget follows a relative target and refuses absolute or escaping ones', () => {
    expect(resolveLinkTarget('package.json', 'shared/base.json')).toBe('shared/base.json');
    expect(resolveLinkTarget('web/package.json', '../shared/base.json')).toBe('shared/base.json');
    expect(resolveLinkTarget('web/package.json', 'base.json')).toBe('web/base.json');
    expect(resolveLinkTarget('package.json', '/etc/x')).toBeNull();
    expect(resolveLinkTarget('package.json', '../x')).toBeNull();
    expect(resolveLinkTarget('package.json', '')).toBeNull();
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
