import type { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical';
import { JUNIT_REPORT_PATH } from '../docker-sandbox-scripts';
import { parseListing } from '../manifest-listing';
import {
  baselined,
  build,
  cas,
  JUNIT_OK,
  LISTING,
  LOCKED_TEXT,
  lockedGoal,
  runResult,
  STRONG,
  sandbox,
  secrets,
  setSandboxed,
  spec,
  store,
  TEST,
  useVerifierHarness,
  verifier,
  verifyOnce,
  WEAK,
} from './verifier-fixtures';

describe('createGoalVerifier', () => {
  useVerifierHarness();

  describe('verify', () => {
    it('converged sets level verified when the worker was sandboxed', async () => {
      const goal = await baselined(spec([STRONG]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('converged');
      expect(r.level).toBe('verified');
      expect(r.verification).toBe('verified');
      expect(r.lockSha256).toBe(store.getLock(goal.id)?.payloadSha256);
      const rows = store.listEvidence(goal.id, { attemptN: 1 });
      expect(rows.some((x) => x.kind === 'check_stdout' && x.producer === 'runner')).toBe(true);
      expect(rows.some((x) => x.kind === 'worker_summary' && x.producer === 'worker')).toBe(true);
      expect(rows.some((x) => x.kind === 'diff')).toBe(true);
    });

    it('converged under a host-shell worker is verified_host', async () => {
      setSandboxed(false);
      const goal = await baselined(spec([STRONG]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('converged');
      expect(r.level).toBe('verified_host');
    });

    it('a weak-only spec that passes converges unverified (P10)', async () => {
      const goal = await baselined(spec([WEAK]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('converged');
      expect(r.level).toBe('unverified');
    });

    it('a failing check retries and carries a redacted output tail', async () => {
      sandbox.results.set(
        'c1',
        runResult({
          exitCode: 1,
          stdout: 'x'.repeat(2000),
          stderr: 'boom: AKIAIOSFODNN7EXAMPLE leaked',
        }),
      );
      const goal = await baselined(spec([STRONG]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('retry');
      const cr = r.perCriterion.find((c) => c.id === 'c1');
      expect(cr?.status).toBe('fail');
      expect(cr?.gap).toContain('build prints ok');
      expect(cr?.gap).toContain('exit code must be 0 but was 1');
      expect(cr?.gap).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(cr?.gap?.length).toBeLessThan(1000);
      expect(cr?.evidenceIds?.length).toBeGreaterThan(0);
    });

    it('evidence map holds only this attempt: a stale runner row cannot prove a pass', async () => {
      const goal = await baselined(spec([STRONG]));
      const stale = store.appendEvidence({
        goalId: goal.id,
        attemptN: 0,
        criterionId: 'c1',
        kind: 'check_stdout',
        producer: 'runner',
        contentSha256: 'f'.repeat(64),
        bytes: 1,
        mime: 'text/plain',
        redacted: false,
        truncated: false,
      });
      const r = await verifyOnce(goal);
      const cr = r.perCriterion.find((c) => c.id === 'c1');
      expect(cr?.evidenceIds).not.toContain(stale.id);
    });

    describe('lock violations (R2)', () => {
      it('R2 tampered payload parks for review and records lock_violation', async () => {
        const goal = await baselined(spec([STRONG]));
        const real = store.getLock(goal.id);
        if (!real) throw new Error('no lock');
        const forged = Object.create(store) as SQLiteGoalStore;
        forged.getLock = () => ({
          ...real,
          payload: { ...real.payload, spec: spec([WEAK]) },
        });
        build({ store: forged });
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.flags).toContain('lock_violation');
        expect(store.getEvents(goal.id).some((e) => e.eventType === 'lock_violation')).toBe(true);
        expect(sandbox.plans).toHaveLength(0);
      });

      it('R2 tampered locked-file blob parks for review', async () => {
        const goal = await baselined(spec([TEST]));
        const row = store
          .listEvidence(goal.id)
          .find((x) => x.kind === 'baseline' && x.criterionId === null);
        if (!row) throw new Error('no locked row');
        cas.blobs.set(row.contentSha256, 'it("always passes");');
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.flags).toContain('lock_violation');
        expect(sandbox.plans).toHaveLength(0);
      });

      it('the first checks_locked event decides: a later forged one changes nothing', async () => {
        const goal = await baselined(spec([STRONG]));
        store.appendEvent(goal.id, 'checks_locked', { sha256: 'forged' });
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('converged');
      });

      it('a first checks_locked event with another sha is a violation', async () => {
        const goal = await baselined(spec([STRONG]));
        const forged = Object.create(store) as SQLiteGoalStore;
        forged.getEvents = () => [
          {
            id: 1,
            goalId: goal.id,
            seq: 1,
            eventType: 'checks_locked',
            payload: { sha256: 'other' },
            createdAt: 0,
          },
        ];
        build({ store: forged });
        const r = await verifyOnce(goal);
        expect(r.flags).toContain('lock_violation');
      });

      it('goal text drift is a violation', async () => {
        const goal = await lockedGoal(spec([STRONG]), { goalText: 'a different goal' });
        await verifier.captureBaseline(goal);
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.reviewReason).toContain('goal text');
      });
    });

    describe('baseline', () => {
      it('is stored once, content-addressed, and read back for diff()', async () => {
        const goal = await lockedGoal(spec([STRONG]));
        await verifier.captureBaseline(goal);
        await verifier.captureBaseline(goal);
        const rows = store
          .listEvidence(goal.id)
          .filter((x) => x.kind === 'baseline' && x.criterionId === 'workspace_manifest');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.producer).toBe('runner');
        await verifyOnce(goal);
        expect(sandbox.diffCalls[0]).toEqual({
          gitHead: 'a'.repeat(40),
          baselineManifest: LISTING,
        });
      });

      it('an EMPTY workspace is refused at capture and stores no baseline (Q1: only the baseline refuses)', async () => {
        sandbox.manifests = [{ sha256: sha256Hex(''), gitHead: null, listing: '' }];
        const goal = await lockedGoal(spec([STRONG]));
        await expect(verifier.captureBaseline(goal)).rejects.toThrow(/empty/);
        expect(store.listEvidence(goal.id).filter((x) => x.kind === 'baseline')).toHaveLength(0);
      });

      it('a tree emptied before verify is judged on the checks, not demoted by the listing compare (Q1)', async () => {
        const goal = await baselined(spec([STRONG]));
        sandbox.manifests = [{ sha256: sha256Hex(''), gitHead: null, listing: '' }];
        sandbox.manifestCalls = 0;
        // What the real sandbox's diff reports for an emptied tree: every baseline path deleted.
        sandbox.diffResult = {
          text: 'D all\n',
          changedPaths: parseListing(LISTING).map((e) => e.path),
          truncated: false,
        };
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('converged');
        expect(r.perCriterion.find((c) => c.id === 'c1')?.status).toBe('pass');
      });

      it('captureBaseline is a no-op for a goal with no lock', async () => {
        const goal = store.create({
          userId: 'u',
          personalityId: 'p',
          origin: 'cli',
          title: 't',
          goalText: 'g',
        });
        await verifier.captureBaseline(goal);
        expect(sandbox.manifestCalls).toBe(0);
        expect(store.listEvidence(goal.id)).toHaveLength(0);
      });

      it('a tampered baseline row is a lock violation', async () => {
        const goal = await baselined(spec([STRONG]));
        const row = store.listEvidence(goal.id, { criterionId: 'workspace_manifest' })[0];
        if (!row) throw new Error('no baseline');
        cas.blobs.set(row.contentSha256, '{"v":1,"gitHead":null,"listing":"empty"}');
        const r = await verifyOnce(goal);
        expect(r.flags).toContain('lock_violation');
        expect(sandbox.diffCalls).toHaveLength(0);
      });

      it('no baseline at all is unverifiable, never "no changes"', async () => {
        const goal = await lockedGoal(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.reviewReason).toContain('unverifiable check c1');
        expect(sandbox.diffCalls).toHaveLength(0);
      });
    });

    describe('sandbox result mapping (P21)', () => {
      it.each([
        ['workspace', 'retry', 'fail'],
        ['limit', 'review', 'unverifiable'],
        ['infra', 'review', 'unverifiable'],
      ] as const)('setupCause %s -> %s', async (cause, decision, status) => {
        sandbox.results.set(
          'c1',
          runResult({
            setupFailed: true,
            setupCause: cause,
            exitCode: null,
            stderr: 'cannot read tree',
          }),
        );
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe(decision);
        const cr = r.perCriterion.find((c) => c.id === 'c1');
        expect(cr?.status).toBe(status);
        expect(cr?.evidence).toContain(cause);
      });

      it('a timeout is a fail', async () => {
        sandbox.results.set('c1', runResult({ timedOut: true, exitCode: null }));
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('retry');
        expect(r.perCriterion[0]?.evidence).toContain('timeout after 120s');
      });

      it('truncated stdout fails not_contains', async () => {
        const notContains: ExecutableCheck = {
          ...STRONG,
          stdout: { op: 'not_contains', value: 'FATAL' },
        };
        sandbox.results.set('c1', runResult({ stdout: 'fine so far', stdoutTruncated: true }));
        const goal = await baselined(spec([notContains]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('retry');
      });

      it.each([
        ['a clean exit', 0],
        ['a failing exit', 1],
      ])('P25 a missing junit report after %s is a FAIL that names why', async (_n, exitCode) => {
        sandbox.results.set('t1', runResult({ junit: null, exitCode }));
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('retry');
        expect(r.perCriterion[0]?.status).toBe('fail');
        expect(r.perCriterion[0]?.evidence).toContain('junit report is missing');
        // The reason says where the report had to be, and how for jest and vitest (live g_a93bc9c5e07e406e).
        expect(r.perCriterion[0]?.evidence).toContain(`must write it to ${JUNIT_REPORT_PATH}`);
        expect(r.perCriterion[0]?.evidence).toContain(
          `JEST_JUNIT_OUTPUT_FILE=${JUNIT_REPORT_PATH}`,
        );
        expect(r.perCriterion[0]?.evidence).toContain(`--outputFile.junit=${JUNIT_REPORT_PATH}`);
        expect(r.perCriterion[0]?.gap).toContain(JUNIT_REPORT_PATH);
      });

      it('P25 an unparseable junit report is a FAIL that names why', async () => {
        sandbox.results.set('t1', runResult({ junit: '<testsuite><testcase' }));
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('fail');
        expect(r.perCriterion[0]?.evidence).toContain('junit report does not parse');
        expect(r.decision).toBe('retry');
      });

      it.each(['infra', 'limit'] as const)(
        'P25 a missing report with setupCause %s stays unverifiable',
        async (cause) => {
          sandbox.results.set(
            't1',
            runResult({ junit: null, exitCode: null, setupFailed: true, setupCause: cause }),
          );
          const goal = await baselined(spec([TEST]));
          const r = await verifyOnce(goal);
          expect(r.perCriterion[0]?.status).toBe('unverifiable');
          expect(r.decision).toBe('review');
        },
      );

      // I-C (P25 amendment): why the report is null decides the status, from CheckRunResult.junitCause.
      it.each([
        ['infra', 'unverifiable', 'review'],
        ['limit', 'unverifiable', 'review'],
        ['workspace', 'fail', 'retry'],
        [null, 'fail', 'retry'],
      ] as const)(
        'I-C a null report with junitCause %s is %s',
        async (junitCause, status, decision) => {
          sandbox.results.set('t1', runResult({ junit: null, junitCause, exitCode: 0 }));
          const goal = await baselined(spec([TEST]));
          const r = await verifyOnce(goal);
          expect(r.perCriterion[0]?.status).toBe(status);
          expect(r.decision).toBe(decision);
          if (status === 'unverifiable') expect(r.perCriterion[0]?.evidence).toContain(junitCause);
        },
      );

      it('I-C a genuine report over the report cap (`limits.junitBytes`) is unverifiable, not a worker fail', async () => {
        sandbox.results.set('t1', runResult({ junit: null, junitCause: 'limit', exitCode: 0 }));
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
        expect(r.perCriterion[0]?.evidence).toContain('limit');
        expect(r.decision).toBe('review');
      });

      it('a 4 MiB junit report parses and passes (the sandbox cap is 8 MiB, not 1)', async () => {
        const big = `<testsuite tests="1"><testcase name="a" classname="x"/><system-out>${'x'.repeat(4 * 1024 * 1024)}</system-out></testsuite>`;
        sandbox.results.set('t1', runResult({ junit: big }));
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('pass');
        expect(r.decision).toBe('converged');
      });

      it.each([
        ['a clean exit', 0, 'unverifiable', 'review'],
        ['a failing exit', 1, 'fail', 'retry'],
      ] as const)(
        'P25 amendment 2: a report over the size cap with %s is %s',
        async (_n, exitCode, status, decision) => {
          build({ junitMaxBytes: 64 });
          sandbox.results.set(
            't1',
            runResult({ junit: `<testsuite>${' '.repeat(200)}</testsuite>`, exitCode }),
          );
          const goal = await baselined(spec([TEST]));
          const r = await verifyOnce(goal);
          expect(r.perCriterion[0]?.status).toBe(status);
          expect(r.perCriterion[0]?.evidence).toContain('limit');
          expect(r.decision).toBe(decision);
        },
      );

      it('a valid junit report passes and the locked file is staged from the lock', async () => {
        sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('converged');
        expect(sandbox.plans[0]?.lockedFiles).toEqual([
          { path: 'a.test.ts', content: LOCKED_TEXT },
        ]);
        expect(sandbox.plans[0]?.wantJUnit).toBe(true);
        expect(
          store.listEvidence(goal.id).some((x) => x.kind === 'junit' && x.producer === 'runner'),
        ).toBe(true);
      });

      it('a failing junit retries', async () => {
        sandbox.results.set(
          't1',
          runResult({
            junit: '<testsuite><testcase name="a"><failure/></testcase></testsuite>',
            exitCode: 1,
          }),
        );
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('retry');
      });

      it('secrets reach the plan env by value and never reach evidence', async () => {
        secrets.set('TOKEN', 'sup3r-s3cret-value');
        const withEnv: ExecutableCheck = {
          ...STRONG,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
          env: { API_TOKEN: '${secrets:TOKEN}' },
        };
        sandbox.results.set('c1', runResult({ stdout: 'build ok token=sup3r-s3cret-value' }));
        const goal = await baselined(spec([withEnv]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('converged');
        expect(sandbox.plans[0]?.env).toEqual({ API_TOKEN: 'sup3r-s3cret-value' });
        for (const row of store.listEvidence(goal.id)) {
          const text = await cas.get(row.contentSha256);
          expect(text ?? '').not.toContain('sup3r-s3cret-value');
        }
      });

      it('an unset secret is unverifiable', async () => {
        const withEnv: ExecutableCheck = {
          ...STRONG,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
          env: { API_TOKEN: '${secrets:MISSING}' },
        };
        const goal = await baselined(spec([withEnv]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.evidence).toContain('MISSING is not set');
      });
    });
  });
});
