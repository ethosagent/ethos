import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { serializeListing } from '../manifest-listing';
import {
  baselinedAnchored as baselined,
  build,
  type FakeSandbox,
  LISTING,
  lockedGoal,
  RUBRIC,
  runResult,
  STRONG,
  sandbox,
  secrets,
  setPanelImpl,
  spec,
  TEST,
  useVerifierHarness,
  verifier,
  verifyOnce,
} from './verifier-fixtures';

describe('createGoalVerifier', () => {
  useVerifierHarness();

  describe('D3 fix round 3', () => {
    const fake = () => sandbox as FakeSandbox;
    const ent = (path: string, type = 'f', digest = 'd') => ({
      path,
      type,
      mode: '644',
      size: '1',
      digest,
    });
    const pk = (scripts: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ scripts, ...extra });
    const isFlagged = (r: { flags?: readonly string[] }) =>
      (r.flags ?? []).includes('test_infra_changed');

    // Item 1 (P25 amendment 2): a failing exit wins over any report cause.
    it.each([
      [1, 'limit'],
      [1, 'infra'],
      [2, 'limit'],
      [137, 'infra'],
    ] as const)(
      'R3-1 exit %s with a null report and junitCause %s is a FAIL',
      async (code, cause) => {
        sandbox.results.set('t1', runResult({ junit: null, junitCause: cause, exitCode: code }));
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('fail');
        expect(r.perCriterion[0]?.evidence).toContain(`exit code ${code}`);
        expect(r.decision).toBe('retry');
      },
    );

    // Item 2a: a package.json that is a symlink at baseline.
    describe('symlinked package.json at baseline', () => {
      const withLink = async (target: string) => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([ent('package.json', 'l', target), ent('shared/base.json')]),
          },
        ];
        fake().files.set('shared/base.json', pk({ test: 'vitest run' }));
        fake().fileErrors.set('package.json', 'symlink'); // the real readFiles refuses a symlink
        return baselined(spec([STRONG]));
      };
      it('R3-2 editing the target is flagged', async () => {
        const goal = await withLink('shared/base.json');
        fake().files.set('shared/base.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = { text: '', changedPaths: ['shared/base.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(isFlagged(r)).toBe(true);
        expect(r.reviewReason).toContain('package.json changed: package.json');
      });
      it('R3-2 an unrelated edit, or a metadata-only target edit, is clean', async () => {
        const goal = await withLink('shared/base.json');
        fake().files.set('shared/base.json', pk({ test: 'vitest run' }, { version: '9' }));
        sandbox.diffResult = {
          text: '',
          changedPaths: ['shared/base.json', 'src/a.ts'],
          truncated: false,
        };
        const r = await verifyOnce(goal);
        expect(isFlagged(r)).toBe(false);
        expect(r.decision).toBe('converged');
      });
      it('R3-2 a relative target is resolved against the link directory', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('web/package.json', 'l', '../shared/base.json'),
              ent('shared/base.json'),
            ]),
          },
        ];
        fake().files.set('shared/base.json', pk({ test: 'a' }));
        const goal = await baselined(spec([STRONG]));
        fake().files.set('shared/base.json', pk({ test: 'b' }));
        sandbox.diffResult = { text: '', changedPaths: ['shared/base.json'], truncated: false };
        expect(isFlagged(await verifyOnce(goal))).toBe(true);
      });
      it.each([['/etc/shared.json'], ['../../outside.json']])(
        'R3-2 a target that cannot be followed (%s) is flagged, fail closed',
        async (target) => {
          const goal = await withLink(target);
          sandbox.diffResult = { text: '', changedPaths: ['src/a.ts'], truncated: false };
          const r = await verifyOnce(goal);
          expect(isFlagged(r)).toBe(true);
          expect(r.reviewReason).toContain('symlink');
        },
      );
      it('R3-2 retargeting the link itself is flagged', async () => {
        const goal = await withLink('shared/base.json');
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        expect(isFlagged(await verifyOnce(goal))).toBe(true);
      });
    });

    // Item 2b: the diff listing must not hide what the checks ran against.
    describe('diff listing stability', () => {
      const CHANGED = serializeListing([ent('x', 'f', 'other-digest')]);
      const moved = async (changedPaths: string[]) => {
        sandbox.manifests = [
          { sha256: 'm1', gitHead: null, listing: LISTING },
          { sha256: 'm1', gitHead: null, listing: LISTING },
          { sha256: 'm1', gitHead: null, listing: CHANGED },
        ];
        sandbox.diffResult = { text: '', changedPaths, truncated: false };
        const goal = await baselined(spec([STRONG]));
        return verifyOnce(goal);
      };
      it('R3-3 a change the after-manifest saw but the diff listing lost is unverifiable', async () => {
        const r = await moved([]);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
        expect(r.perCriterion[0]?.evidence).toContain('workspace changed');
      });
      it('R3-3 the diff listing agreeing with the after-manifest verifies', async () => {
        const r = await moved(['x']);
        expect(r.decision).toBe('converged');
      });
    });

    // Item 4: publishConfig is no longer metadata.
    it('R3-4 a publishConfig edit is flagged', async () => {
      sandbox.manifests = [
        { sha256: 'm1', gitHead: null, listing: serializeListing([ent('package.json')]) },
      ];
      fake().files.set('package.json', pk({}, { publishConfig: { directory: 'a' } }));
      const goal = await baselined(spec([STRONG]));
      fake().files.set('package.json', pk({}, { publishConfig: { directory: 'dist' } }));
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      expect(isFlagged(await verifyOnce(goal))).toBe(true);
    });

    // Item 5: X13, more than 100 changed package.json at verify time are read in chunks.
    it('R3-5 X13 120 changed package.json files are re-read in chunks of at most 100', async () => {
      const paths = Array.from({ length: 120 }, (_v, n) => `p${n}/package.json`);
      sandbox.manifests = [
        { sha256: 'm1', gitHead: null, listing: serializeListing(paths.map((p) => ent(p))) },
      ];
      for (const p of paths) fake().files.set(p, pk({ test: 'a' }));
      const goal = await baselined(spec([STRONG]));
      const before = fake().readCalls.length;
      for (const p of paths) fake().files.set(p, pk({ test: 'b' }));
      sandbox.diffResult = { text: '', changedPaths: paths, truncated: false };
      const r = await verifyOnce(goal);
      expect(isFlagged(r)).toBe(true);
      const verifyCalls = fake().readCalls.slice(before);
      expect(verifyCalls.length).toBeGreaterThanOrEqual(2);
      expect(verifyCalls.every((c) => c.length <= 100)).toBe(true);
      expect(verifyCalls.flat()).toHaveLength(120);
    });

    // Item 6: __proto__ keys never false-flag.
    it('R3-6 an unchanged manifest with a __proto__ key is not flagged', async () => {
      sandbox.manifests = [
        { sha256: 'm1', gitHead: null, listing: serializeListing([ent('package.json')]) },
      ];
      fake().files.set('package.json', '{"__proto__": {"a": 1}, "scripts": {"test": "x"}}');
      const goal = await baselined(spec([STRONG]));
      fake().files.set('package.json', '{"__proto__": {"a": 1},  "scripts": {"test": "x"}}');
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      const r = await verifyOnce(goal);
      expect(isFlagged(r)).toBe(false);
      expect(r.decision).toBe('converged');
    });

    // Item 7 (folded in from D4): a lock without a real baseline sha is a lock violation.
    it.each([['m'], [''], ['f'.repeat(63)]])(
      'R3-7 a non-hex lock baseline sha (%j) is a lock violation',
      async (sha) => {
        const goal = await lockedGoal(spec([STRONG]), { manifestSha256: sha });
        await verifier.captureBaseline(goal);
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.flags).toContain('lock_violation');
        expect(sandbox.plans).toHaveLength(0);
      },
    );

    it('R3-7 a non-hex lock sha is a violation even with no baseline captured', async () => {
      const goal = await lockedGoal(spec([STRONG]), { manifestSha256: 'm' });
      const r = await verifyOnce(goal);
      expect(r.flags).toContain('lock_violation');
      expect(r.reviewReason).toContain('sha256');
    });

    // Item 5: X10 and X11, secrets reach the final pass.
    describe('secret union across checks', () => {
      const NUMC: ExecutableCheck = {
        id: 'c3',
        kind: 'command',
        description: 'prints a big number',
        run: 'pnpm count',
        stdout: { op: 'number', cmp: '>', value: 1 },
      };
      const ref = (name: string): Record<string, `${'$'}{secrets:${string}}`> => ({
        T: `${'$'}{secrets:${name}}`,
      });
      it('R3-5 X10 two refs that sanitise to one label both stay scrubbed', async () => {
        secrets.set('a.b', 'AAAA-secret-1');
        secrets.set('a/b', 'BBBB-secret-2');
        const c1: ExecutableCheck = { ...STRONG, id: 'c1', env: ref('a.b') };
        const c2: ExecutableCheck = { ...STRONG, id: 'c2', env: ref('a/b') };
        sandbox.results.set('c3', runResult({ stdout: 'x AAAA-secret-1 y BBBB-secret-2' }));
        const goal = await baselined(spec([c1, c2, NUMC]));
        const r = await verifyOnce(goal);
        expect(r.perCriterion.find((c) => c.id === 'c3')?.status).toBe('fail');
        const text = JSON.stringify(r);
        expect(text).not.toContain('AAAA-secret-1');
        expect(text).not.toContain('BBBB-secret-2');
      });
      it('R3-5 X11 a secret resolved by a check that then throws is still scrubbed', async () => {
        secrets.set('TOKEN', 'sup3r-thrown-value');
        const c1: ExecutableCheck = { ...STRONG, id: 'c1', env: ref('TOKEN') };
        sandbox.results.set('c1', async () => {
          throw new Error('docker went away');
        });
        sandbox.results.set('c3', runResult({ stdout: 'leak sup3r-thrown-value' }));
        const goal = await baselined(spec([c1, NUMC]));
        const r = await verifyOnce(goal);
        expect(r.perCriterion.find((c) => c.id === 'c1')?.status).toBe('unverifiable');
        expect(r.perCriterion.find((c) => c.id === 'c3')?.status).toBe('fail');
        expect(JSON.stringify(r)).not.toContain('sup3r-thrown-value');
      });
    });
  });

  describe('detail strings are redacted before they enter the verdict', () => {
    const NUM: Extract<ExecutableCheck, { kind: 'command' }> = {
      id: 'c1',
      kind: 'command',
      description: 'prints a big number',
      run: 'pnpm count',
      stdout: { op: 'number', cmp: '>', value: 1 },
    };

    it('a matcher detail that shows output never carries a token shape', async () => {
      sandbox.results.set('c1', runResult({ stdout: 'AKIAIOSFODNN7EXAMPLE' }));
      const goal = await baselined(spec([NUM]));
      const r = await verifyOnce(goal);
      const cr = r.perCriterion[0];
      expect(cr?.status).toBe('fail');
      expect(cr?.evidence).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(cr?.gap ?? '').not.toContain('AKIAIOSFODNN7EXAMPLE');
    });

    it('a resolved secret value never reaches the verdict detail or the retry gap', async () => {
      secrets.set('TOKEN', 'sup3r-s3cret-value');
      const withEnv: ExecutableCheck = {
        ...NUM,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
        env: { API_TOKEN: '${secrets:TOKEN}' },
      };
      sandbox.results.set('c1', runResult({ stdout: 'sup3r-s3cret-value' }));
      const goal = await baselined(spec([withEnv]));
      const r = await verifyOnce(goal);
      const cr = r.perCriterion[0];
      expect(cr?.status).toBe('fail');
      expect(JSON.stringify(r)).not.toContain('sup3r-s3cret-value');
    });

    it('a judge rationale is redacted in the verdict (evidence and gap)', async () => {
      sandbox.results.set('c1', runResult({ exitCode: 2 }));
      setPanelImpl((i) => ({
        itemId: i.item.id,
        status: 'fail',
        score: 0,
        votes: [
          {
            alias: 'j1',
            family: 'openai',
            met: false,
            score: 0,
            rationale: 'found AKIAIOSFODNN7EXAMPLE in the diff',
            evidenceIds: [],
          },
        ],
        evidenceIds: [],
        judgeFamily: 'cross',
      }));
      build();
      const goal = await baselined(spec([STRONG], [RUBRIC]));
      const r = await verifyOnce(goal);
      const cr = r.perCriterion.find((c) => c.id === 'r1');
      expect(cr?.gap).toContain('found');
      expect(JSON.stringify(r)).not.toContain('AKIAIOSFODNN7EXAMPLE');
    });

    it('N14 the review reason is redacted: a worker-chosen path never carries a token shape', async () => {
      const goal = await baselined(spec([STRONG]));
      sandbox.diffResult = {
        text: '',
        changedPaths: ['AKIAIOSFODNN7EXAMPLE/conftest.py'],
        truncated: false,
      };
      const r = await verifyOnce(goal);
      expect(r.reviewReason).toContain('test_infra_changed');
      expect(r.reviewReason).not.toContain('AKIAIOSFODNN7EXAMPLE');
    });

    it("one check's resolved secret is scrubbed from another check's detail", async () => {
      secrets.set('TOKEN', 'sup3r-s3cret-value');
      const withEnv: ExecutableCheck = {
        ...NUM,
        id: 'c1',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
        env: { API_TOKEN: '${secrets:TOKEN}' },
      };
      const other: ExecutableCheck = { ...NUM, id: 'c2', description: 'prints another number' };
      sandbox.results.set('c1', runResult({ stdout: '5' }));
      sandbox.results.set('c2', runResult({ stdout: 'leaked sup3r-s3cret-value' }));
      const goal = await baselined(spec([withEnv, other]));
      const r = await verifyOnce(goal);
      const cr = r.perCriterion.find((c) => c.id === 'c2');
      expect(cr?.status).toBe('fail');
      expect(cr?.evidence).toContain('REDACTED');
      expect(JSON.stringify(r)).not.toContain('sup3r-s3cret-value');
    });

    it('setup stderr and thrown error text are redacted too', async () => {
      sandbox.results.set(
        'c1',
        runResult({
          setupFailed: true,
          setupCause: 'workspace',
          exitCode: null,
          stderr: 'bad entry AKIAIOSFODNN7EXAMPLE',
        }),
      );
      const goal = await baselined(spec([STRONG]));
      expect(JSON.stringify(await verifyOnce(goal))).not.toContain('AKIAIOSFODNN7EXAMPLE');
      sandbox.results.set('c1', async () => {
        throw new Error('docker said AKIAIOSFODNN7EXAMPLE');
      });
      const r2 = await verifyOnce(goal, { attemptN: 2 });
      expect(r2.perCriterion[0]?.status).toBe('unverifiable');
      expect(JSON.stringify(r2)).not.toContain('AKIAIOSFODNN7EXAMPLE');
    });
  });
});
