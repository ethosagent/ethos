import type { ExecutableCheck, Goal } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../canonical';
import { serializeListing } from '../manifest-listing';
import {
  baselinedAnchored as baselined,
  build,
  cas,
  evidence,
  type FakeSandbox,
  IMG,
  LISTING,
  lockedGoal,
  STRONG,
  sandbox,
  secrets,
  spec,
  store,
  useVerifierHarness,
  verifier,
  verifyOnce,
} from './verifier-fixtures';

describe('createGoalVerifier', () => {
  useVerifierHarness();

  describe('package.json scripts are compared parsed, never from diff text (P22)', () => {
    const PKG_LISTING = serializeListing([
      { path: 'package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
      { path: 'web/package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
      { path: 'node_modules/x/package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
    ]);
    const fake = () => sandbox as FakeSandbox;
    const pkg = (scripts: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ name: 'x', scripts, ...extra });

    /** Baseline with the given package.json texts on disk; the caller then changes them. */
    async function baselinedWithPackages(files: Record<string, string>) {
      sandbox.manifests = [{ sha256: 'm1', gitHead: null, listing: PKG_LISTING }];
      fake().files.set('web/package.json', pkg({}));
      for (const [p, t] of Object.entries(files)) fake().files.set(p, t);
      return baselined(spec([STRONG]));
    }
    const flagged = async (goal: Goal, attemptN = 1) => {
      const r = await verifyOnce(goal, { attemptN });
      return { r, flagged: (r.flags ?? []).includes('test_infra_changed') };
    };

    it('E1 a one-line scripts object that is edited is flagged', async () => {
      const goal = await baselinedWithPackages({
        'package.json': '{"scripts": { "test": "vitest run" }}',
      });
      fake().files.set('package.json', '{"scripts": { "test": "node forge.js" }}');
      sandbox.diffResult = {
        text: 'diff --git a/package.json b/package.json\n-  "scripts": { "test": "vitest run" },\n+  "scripts": { "test": "node forge.js" },\n',
        changedPaths: ['package.json'],
        truncated: false,
      };
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.decision).toBe('review');
      expect(r.reviewReason).toContain('package.json changed: package.json');
    });

    it('E2 a forged diff header in an earlier file hides nothing', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'vitest run' }) });
      fake().files.set('package.json', pkg({ test: 'node forge.js' }));
      sandbox.diffResult = {
        text: 'diff --git a/aaa.txt b/aaa.txt\n+diff --git a/package.json b/package.json\n+nothing\ndiff --git a/package.json b/package.json\n-    "test": "vitest run",\n+    "test": "node forge.js",\n',
        changedPaths: ['aaa.txt', 'package.json'],
        truncated: false,
      };
      expect((await flagged(goal)).flagged).toBe(true);
    });

    it('E3 a binary-patch diff (.gitattributes) hides nothing, and .gitattributes is itself infra', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'vitest run' }) });
      fake().files.set('package.json', pkg({ test: 'node forge.js' }));
      sandbox.diffResult = {
        text: 'diff --git a/package.json b/package.json\nGIT binary patch\nliteral 12\nzcmXYZ\n',
        changedPaths: ['.gitattributes', 'package.json'],
        truncated: false,
      };
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.reviewReason).toContain('.gitattributes');
    });

    it('E4 a patched dependency or installer config is test_infra_changed', async () => {
      const goal = await baselined(spec([STRONG]));
      const cases = [
        ['node_modules/vitest/dist/cli.js'],
        ['packages/a/node_modules/.bin/vitest'],
        ['.npmrc'],
        ['.pnpmfile.cjs'],
      ];
      for (const [n, changed] of cases.entries()) {
        sandbox.diffResult = { text: '', changedPaths: changed, truncated: false };
        const { r, flagged: f } = await flagged(goal, n + 1);
        expect(f).toBe(true);
        expect(r.decision).toBe('review');
      }
    });

    it('reordering keys and changing metadata is not a change (P27 allowlist)', async () => {
      const goal = await baselinedWithPackages({
        'package.json': pkg({ test: 'vitest run', build: 'tsc' }, { version: '1.0.0' }),
      });
      fake().files.set(
        'package.json',
        JSON.stringify({
          version: '2.0.0',
          description: 'new words',
          keywords: ['k'],
          license: 'MIT',
          author: 'me',
          scripts: { build: 'tsc', test: 'vitest run' },
          name: 'renamed',
        }),
      );
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      const { r, flagged: f } = await flagged(goal);
      expect(r.reviewReason).toBeUndefined();
      expect(f).toBe(false);
      expect(r.decision).toBe('converged');
    });

    // P27 / probe PB: every non-metadata key of package.json can change what `test` runs.
    it.each([
      ['a jest config key', { jest: { reporters: ['./forge.js'] } }],
      ['a mocha key', { mocha: { require: ['./forge.js'] } }],
      ['a babel key', { babel: { plugins: ['./forge.js'] } }],
      ['npm config', { config: { x: '1' } }],
      ['workspaces', { workspaces: ['forged/*'] }],
      ['a file: dependency', { devDependencies: { vitest: 'file:./forged' } }],
      ['a link: dependency', { dependencies: { vitest: 'link:./forged' } }],
      ['an optional dependency', { optionalDependencies: { a: '1' } }],
      ['a peer dependency', { peerDependencies: { a: '1' } }],
      ['overrides', { overrides: { vitest: 'file:./forged' } }],
      ['resolutions', { resolutions: { vitest: 'file:./forged' } }],
      ['a pnpm key', { pnpm: { overrides: { vitest: 'file:./forged' } } }],
      ['packageManager', { packageManager: 'yarn@4.0.0' }],
      ['type', { type: 'module' }],
      ['exports', { exports: './forge.js' }],
      ['imports', { imports: { '#x': './forge.js' } }],
      ['bin', { bin: { vitest: './forge.js' } }],
      ['main', { main: 'forge.js' }],
    ])('P27 a changed %s is test_infra_changed', async (_n, extra) => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'vitest run' }) });
      fake().files.set('package.json', pkg({ test: 'vitest run' }, extra));
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.decision).toBe('review');
      expect(r.reviewReason).toContain('package.json changed: package.json');
    });

    it('P27 a new workspace package.json with only a bin and no scripts is flagged', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'vitest run' }) });
      fake().files.set('forged/package.json', JSON.stringify({ name: 'vitest', bin: 'x.js' }));
      sandbox.diffResult = { text: '', changedPaths: ['forged/package.json'], truncated: false };
      expect((await flagged(goal)).flagged).toBe(true);
    });

    // P27 globs: one pin per new family (the unit-level table is in test-infra.test.ts).
    it.each([
      'vite.config.ts',
      'vitest.setup.ts',
      'setupTests.js',
      'jest.setup.js',
      'babel.config.js',
      '.babelrc.json',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'Cargo.lock',
      'go.sum',
      '.pnp.cjs',
      '.yarn/releases/yarn-4.cjs',
      'go.work',
      'vendor/github.com/x/y.go',
      '.venv/lib/python3.12/site-packages/pytest/__init__.py',
      'x/evil.pth',
      'sitecustomize.py',
    ])('P27 a changed %s is test_infra_changed', async (path) => {
      const goal = await baselined(spec([STRONG]));
      sandbox.diffResult = { text: '', changedPaths: [path], truncated: false };
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.decision).toBe('review');
    });

    // I-A: the real sandbox answers 100 paths per readFiles call; the FakeSandbox enforces the same.
    it('I-A a tree with 250 package.json files captures and verifies with no false flag', async () => {
      const entries = Array.from({ length: 250 }, (_v, n) => ({
        path: `pkgs/p${n}/package.json`,
        type: 'f' as const,
        mode: '644',
        size: '1',
        digest: `d${n}`,
      }));
      sandbox.manifests = [{ sha256: 'm1', gitHead: null, listing: serializeListing(entries) }];
      for (const e of entries) fake().files.set(e.path, pkg({ test: 'vitest run' }));
      const goal = await baselined(spec([STRONG]));
      const baselineReads = fake().readCalls.length;
      expect(baselineReads).toBeGreaterThanOrEqual(3);
      expect(fake().readCalls.every((c) => c.length <= 100)).toBe(true);
      const snap = store.listEvidence(goal.id, { criterionId: 'package_manifests' })[0];
      if (!snap) throw new Error('no scripts row');
      const stored = await evidence.read(snap, { operator: true });
      if (!('text' in stored)) throw new Error('scripts row refused');
      const packages: Record<string, unknown> = JSON.parse(stored.text).packages;
      expect(Object.keys(packages)).toHaveLength(250);
      expect(Object.values(packages).includes('unparsable')).toBe(false);

      const { r, flagged: f } = await flagged(goal);
      expect(r.reviewReason).toBeUndefined();
      expect(f).toBe(false);
      expect(r.decision).toBe('converged');
      // The content-hash listing proves the unchanged files unchanged: nothing is re-read at verify.
      expect(
        fake()
          .readCalls.slice(baselineReads)
          .flat()
          .some((p) => p.endsWith('package.json')),
      ).toBe(false);
    });

    it('I-A one changed package.json among 250 is re-read and flagged', async () => {
      const entries = Array.from({ length: 250 }, (_v, n) => ({
        path: `pkgs/p${n}/package.json`,
        type: 'f' as const,
        mode: '644',
        size: '1',
        digest: `d${n}`,
      }));
      sandbox.manifests = [{ sha256: 'm1', gitHead: null, listing: serializeListing(entries) }];
      for (const e of entries) fake().files.set(e.path, pkg({ test: 'vitest run' }));
      const goal = await baselined(spec([STRONG]));
      fake().files.set(
        'pkgs/p230/package.json',
        pkg({ test: 'vitest run' }, { devDependencies: { vitest: 'file:./forged' } }),
      );
      sandbox.diffResult = {
        text: '',
        changedPaths: ['pkgs/p230/package.json'],
        truncated: false,
      };
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.reviewReason).toContain('pkgs/p230/package.json');
    });

    it('N19 a single package.json is captured and compared', async () => {
      sandbox.manifests = [
        {
          sha256: 'm1',
          gitHead: null,
          listing: serializeListing([
            { path: 'package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
          ]),
        },
      ];
      fake().files.set('package.json', pkg({ test: 'vitest run' }));
      const goal = await baselined(spec([STRONG]));
      const row = store.listEvidence(goal.id, { criterionId: 'package_manifests' })[0];
      if (!row) throw new Error('no scripts row');
      const text = await evidence.read(row, { operator: true });
      expect('text' in text && JSON.parse(text.text).packages['package.json']).toBe(
        '{"scripts":{"test":"vitest run"}}',
      );
      fake().files.set('package.json', pkg({ test: 'node forge.js' }));
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      expect((await flagged(goal)).flagged).toBe(true);
    });

    it('N20 a package.json that cannot be read at capture is unparsable in the baseline and flags when it changes', async () => {
      sandbox.manifests = [
        {
          sha256: 'm1',
          gitHead: null,
          listing: serializeListing([
            { path: 'package.json', type: 'f', mode: '644', size: '1', digest: 'd' },
          ]),
        },
      ];
      fake().files.set('package.json', pkg({ test: 'vitest run' }));
      fake().fileErrors.set('package.json', 'no result');
      const goal = await baselined(spec([STRONG]));
      const row = store.listEvidence(goal.id, { criterionId: 'package_manifests' })[0];
      if (!row) throw new Error('no scripts row');
      const text = await evidence.read(row, { operator: true });
      expect('text' in text && JSON.parse(text.text).packages['package.json']).toBe('unparsable');
    });

    it('a nested package.json with a new script is flagged; node_modules package.json is not read', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'a' }) });
      fake().files.set('web/package.json', pkg({ test: 'node forge.js' }));
      sandbox.diffResult = { text: '', changedPaths: ['web/package.json'], truncated: false };
      expect((await flagged(goal)).flagged).toBe(true);
    });

    it('an unparsable package.json on either side fails closed', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'a' }) });
      fake().files.set('package.json', '{ not json');
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.reviewReason).toContain('package.json unparsable');
      const g2 = await baselinedWithPackages({ 'package.json': '{ not json' });
      fake().files.set('package.json', pkg({ test: 'a' }));
      expect((await flagged(g2)).flagged).toBe(true);
    });

    it('the baseline copy is stored as a runner baseline row and a tampered copy is a lock violation', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'vitest run' }) });
      const row = store.listEvidence(goal.id, { criterionId: 'package_manifests' })[0];
      expect(row?.kind).toBe('baseline');
      expect(row?.producer).toBe('runner');
      if (!row) throw new Error('no scripts row');
      cas.blobs.set(row.contentSha256, '{"v":1,"packages":{}}');
      const r = await verifyOnce(goal);
      expect(r.flags).toContain('lock_violation');
      expect(sandbox.plans).toHaveLength(0);
    });

    it('N22 a manifests baseline row of the wrong shape is a lock violation, never an empty baseline', async () => {
      const goal = await lockedGoal(spec([STRONG]));
      const bad = '{"v":2,"packages":5}';
      await evidence.putLockedFile({
        goalId: goal.id,
        path: '(package.json scripts baseline)',
        text: bad,
        sha256: sha256Hex(bad),
        criterionId: 'package_manifests',
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
      await verifier.captureBaseline(goal);
      const r = await verifyOnce(goal);
      expect(r.flags).toContain('lock_violation');
      expect(sandbox.plans).toHaveLength(0);
    });

    it('a package.json that cannot be read at verify is flagged, never skipped', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'a' }) });
      fake().fileErrors.set('package.json', 'no result');
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.reviewReason).toContain('could not be read');
    });

    it('a baseline with no manifests copy is flagged, never trusted', async () => {
      const goal = await lockedGoal(spec([STRONG]), { lockedPaths: ['a.test.ts'] });
      const m = await sandbox.manifest();
      const text = JSON.stringify({ v: 1, gitHead: m.gitHead, listing: m.listing });
      await evidence.putLockedFile({
        goalId: goal.id,
        path: '(workspace baseline)',
        text,
        sha256: sha256Hex(text),
        criterionId: 'workspace_manifest',
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.reviewReason).toContain('manifests baseline');
    });

    it('the manifests copy is written before the manifest row, so a crash between leaves the capture redoable', async () => {
      const goal = await lockedGoal(spec([STRONG]));
      const orig = evidence.putLockedFile.bind(evidence);
      let calls = 0;
      vi.spyOn(evidence, 'putLockedFile').mockImplementation((i) => {
        if (++calls === 2) throw new Error('crash after the first row');
        return orig(i);
      });
      await expect(verifier.captureBaseline(goal)).rejects.toThrow('crash');
      vi.restoreAllMocks();
      expect(store.listEvidence(goal.id, { criterionId: 'workspace_manifest' })).toHaveLength(0);
      await verifier.captureBaseline(goal);
      expect(store.listEvidence(goal.id, { criterionId: 'workspace_manifest' })).toHaveLength(1);
      expect((await flagged(goal)).flagged).toBe(false);
    });
  });

  describe('verify runs in the lock, not in current config (P24)', () => {
    const OTHER = `other@sha256:${'b'.repeat(64)}`;
    const SQL: ExecutableCheck = {
      id: 's1',
      kind: 'sql',
      description: 'one row',
      driver: 'sqlite',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
      dsn: '${secrets:DB}',
      query: 'select 1',
      expect: { op: 'contains', value: '1' },
    };

    it('check images come from the lock even when deps.images differs', async () => {
      secrets.set('DB', 'file:/x.db');
      build({ images: { default: OTHER, byDriver: { sqlite: OTHER } } });
      const goal = await lockedGoal(spec([STRONG, SQL]), {
        imagesByDriver: { sqlite: IMG },
      });
      await verifier.captureBaseline(goal);
      await verifyOnce(goal);
      expect(sandbox.plans.map((p) => [p.checkId, p.image])).toEqual([
        ['c1', IMG],
        ['s1', IMG],
      ]);
    });

    it('a driver the lock recorded no image for is unverifiable, whatever config says now', async () => {
      secrets.set('DB', 'file:/x.db');
      build({ images: { default: IMG, byDriver: { sqlite: OTHER } } });
      const goal = await lockedGoal(spec([SQL]));
      await verifier.captureBaseline(goal);
      const r = await verifyOnce(goal);
      expect(r.perCriterion[0]?.status).toBe('unverifiable');
      expect(r.perCriterion[0]?.evidence).toContain('lock');
      expect(sandbox.plans).toHaveLength(0);
    });

    it('a stored baseline listing whose sha256 differs from the lock is a lock violation', async () => {
      const goal = await lockedGoal(spec([STRONG]), { manifestSha256: 'f'.repeat(64) });
      await verifier.captureBaseline(goal);
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('review');
      expect(r.flags).toContain('lock_violation');
      expect(r.reviewReason).toContain('baseline');
      expect(sandbox.plans).toHaveLength(0);
    });

    it('a matching baseline sha256 verifies', async () => {
      const goal = await lockedGoal(spec([STRONG]), { manifestSha256: sha256Hex(LISTING) });
      await verifier.captureBaseline(goal);
      expect((await verifyOnce(goal)).decision).toBe('converged');
    });
  });
});
