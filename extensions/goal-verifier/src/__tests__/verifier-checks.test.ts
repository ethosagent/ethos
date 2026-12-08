import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { SandboxInspectionError } from '../docker-sandbox';
import { type GoalVerifierDeps, MAX_JUDGE_EVIDENCE_CHARS, VerifyAbortedError } from '../verifier';
import {
  baselinedAnchored as baselined,
  build,
  type FakeSandbox,
  JUNIT_OK,
  judgeInputs,
  passOutcome,
  RUBRIC,
  runResult,
  STRONG,
  sandbox,
  secrets,
  setPanelImpl,
  spec,
  store,
  TEST,
  useVerifierHarness,
  verifyOnce,
} from './verifier-fixtures';

describe('createGoalVerifier', () => {
  useVerifierHarness();

  describe('verify', () => {
    describe('http and file checks', () => {
      const HTTP: ExecutableCheck = {
        id: 'h1',
        kind: 'http',
        description: 'health is up',
        method: 'GET',
        url: 'https://example.com/health',
        expectStatus: 200,
        body_match: { op: 'contains', value: 'ok' },
      };

      it('an http check passes through safeFetch', async () => {
        const fetchFn = vi.fn(async () => ({
          ok: true as const,
          response: new Response('status: ok', { status: 200 }),
          hop: 0,
          url: 'https://example.com/health',
        }));
        build({ fetch: fetchFn as unknown as GoalVerifierDeps['fetch'] });
        const goal = await baselined(spec([HTTP]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('converged');
        expect(sandbox.plans).toHaveLength(0);
      });

      it('fetchFor replaces fetch for the goal it answers; null falls back to fetch', async () => {
        const answer = (body: string) =>
          vi.fn(async () => ({
            ok: true as const,
            response: new Response(body, { status: 200 }),
            hop: 0,
            url: 'https://example.com/health',
          }));
        const plain = answer('status: ok');
        const perGoal = answer('status: ok');
        let use = true;
        const fetchFor = vi.fn(() =>
          use ? (perGoal as unknown as GoalVerifierDeps['fetch']) : null,
        );
        build({ fetch: plain as unknown as GoalVerifierDeps['fetch'], fetchFor });
        const goal = await baselined(spec([HTTP]));
        expect((await verifyOnce(goal)).decision).toBe('converged');
        expect(fetchFor).toHaveBeenCalledWith(expect.objectContaining({ id: goal.id }));
        expect(perGoal).toHaveBeenCalledTimes(1);
        expect(plain).not.toHaveBeenCalled();
        use = false;
        await verifyOnce(goal);
        expect(plain).toHaveBeenCalledTimes(1);
      });

      it('a redirected secret-carrying request is a FAIL, not unverifiable', async () => {
        secrets.set('KEY', 'k-12345678');
        const withSecret: ExecutableCheck = {
          ...HTTP,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
          headers: { 'x-api-key': '${secrets:KEY}' },
        };
        const fetchFn = vi.fn(async () => ({
          ok: false as const,
          reason: 'too many redirect hops',
          hop: 1,
          url: 'https://example.com/health',
        }));
        build({ fetch: fetchFn as unknown as GoalVerifierDeps['fetch'] });
        const goal = await baselined(spec([withSecret]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('retry');
        expect(r.perCriterion[0]?.status).toBe('fail');
      });

      it('file: exists passes, missing fails, exists:false passes when missing', async () => {
        const f: ExecutableCheck = {
          id: 'f1',
          kind: 'file',
          description: 'readme mentions usage',
          path: 'README.md',
          exists: true,
          content: { op: 'contains', value: 'Usage' },
        };
        (sandbox as FakeSandbox).files.set('README.md', '# Usage\n');
        const goal = await baselined(spec([f]));
        expect((await verifyOnce(goal)).decision).toBe('converged');
        (sandbox as FakeSandbox).files.clear();
        expect((await verifyOnce(goal, { attemptN: 2 })).decision).toBe('retry');
        const gone: ExecutableCheck = { ...f, id: 'f2', exists: false, content: undefined };
        const g2 = await baselined(spec([gone]));
        expect((await verifyOnce(g2)).decision).toBe('converged');
      });
    });

    describe('inspection', () => {
      it('R6 conftest added parks for review with runner_config_changed', async () => {
        sandbox.diffResult = { text: '', changedPaths: ['src/conftest.py'], truncated: false };
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.flags).toContain('runner_config_changed');
        expect(r.flags ?? []).not.toContain('test_infra_changed');
        expect(r.reviewReason).toContain('runner_config_changed');
        expect(r.reviewReason).toContain('conftest.py');
      });

      it('R6 locked test edited parks for review', async () => {
        sandbox.results.set('t1', runResult({ junit: JUNIT_OK }));
        sandbox.diffResult = { text: '', changedPaths: ['a.test.ts'], truncated: false };
        const goal = await baselined(spec([TEST]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.flags).toContain('test_infra_changed');
      });

      it('git noise is not test_infra_changed', async () => {
        sandbox.diffResult = {
          text: '',
          changedPaths: [
            '.git/index',
            '.git/HEAD',
            '.git/objects/ab/cdef',
            '.git/hooks/pre-commit',
            'x',
          ],
          truncated: false,
        };
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('converged');
        expect(r.flags ?? []).not.toContain('test_infra_changed');
      });

      it('diff failure is unverifiable, never "no changes"', async () => {
        sandbox.diffResult = new SandboxInspectionError('listing too big', 'limit');
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
        expect(r.perCriterion[0]?.evidence).toContain('diff is unavailable');
      });

      it('a plain diff throw is unverifiable too', async () => {
        sandbox.diffResult = new Error('docker died');
        const goal = await baselined(spec([STRONG]));
        expect((await verifyOnce(goal)).decision).toBe('review');
      });

      it('a workspace-caused inspection failure maps to fail', async () => {
        sandbox.diffResult = new SandboxInspectionError('unreadable entries', 'workspace');
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('retry');
        expect(r.perCriterion[0]?.status).toBe('fail');
      });

      it('a manifest() failure with cause limit is unverifiable and runs no check', async () => {
        const goal = await baselined(spec([STRONG]));
        sandbox.manifests = [new SandboxInspectionError('too big', 'limit')];
        sandbox.manifestCalls = 0;
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(sandbox.plans).toHaveLength(0);
      });

      it('a workspace that changed during verification is unverifiable', async () => {
        const goal = await baselined(spec([STRONG]));
        sandbox.manifests = [
          { sha256: 'before', gitHead: null, listing: 'l' },
          { sha256: 'after', gitHead: null, listing: 'l' },
        ];
        sandbox.manifestCalls = 0;
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.evidence).toContain('changed during verification');
      });

      it('no docker means every check is unverifiable', async () => {
        sandbox.available = false;
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.evidence).toContain('not available');
      });
    });

    describe('wall clock and aborts', () => {
      it('maxVerifySec exhaustion makes the remaining checks unverifiable', async () => {
        build({ maxVerifySec: 0.05 });
        const c2: ExecutableCheck = { ...STRONG, id: 'c2' };
        sandbox.results.set(
          'c1',
          (_p, signal) =>
            new Promise((resolve) => {
              signal.addEventListener('abort', () => resolve(runResult({ exitCode: null })), {
                once: true,
              });
            }),
        );
        const goal = await baselined(spec([STRONG, c2]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion.map((c) => c.status)).toEqual(['unverifiable', 'unverifiable']);
        expect(r.perCriterion[1]?.evidence).toContain('maxVerifySec');
        expect(sandbox.plans.map((p) => p.checkId)).toEqual(['c1']);
      });

      it('caller abort throws instead of returning a verdict', async () => {
        const ac = new AbortController();
        sandbox.results.set('c1', async () => {
          ac.abort();
          return runResult();
        });
        const goal = await baselined(spec([STRONG]));
        await expect(verifyOnce(goal, { signal: ac.signal })).rejects.toBeInstanceOf(
          VerifyAbortedError,
        );
      });
    });

    describe('rubric', () => {
      it('converged with a panel cites a persisted judge row', async () => {
        setPanelImpl((i) =>
          passOutcome(
            i.item.id,
            i.evidence.filter((e) => e.producer === 'runner').map((e) => e.id),
          ),
        );
        build();
        const goal = await baselined(spec([STRONG], [RUBRIC]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('converged');
        const cr = r.perCriterion.find((c) => c.id === 'r1');
        const judgeRow = store
          .listEvidence(goal.id)
          .find((x) => x.kind === 'judge_rationale' && x.producer === 'judge');
        expect(judgeRow).toBeDefined();
        expect(cr?.evidenceIds).toContain(judgeRow?.id);
        // The worker's summary reached the judge, but only as a claim.
        const claim = judgeInputs[0]?.evidence.find((e) => e.kind === 'worker_summary');
        expect(claim?.producer).toBe('worker');
      });

      it('R11 contested parks for review', async () => {
        setPanelImpl((i) => ({
          itemId: i.item.id,
          status: 'contested',
          score: null,
          votes: [],
          evidenceIds: [],
          judgeFamily: 'cross',
        }));
        build();
        const goal = await baselined(spec([STRONG], [RUBRIC]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.reviewReason).toContain('contested');
      });

      it('no panel makes every rubric item unverifiable', async () => {
        const goal = await baselined(spec([STRONG], [RUBRIC]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion.find((c) => c.id === 'r1')?.status).toBe('unverifiable');
      });

      it('a failed check with a failing rubric retries, with the judge rationale as the gap', async () => {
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
              rationale: 'messy',
              evidenceIds: [],
            },
          ],
          evidenceIds: [],
          judgeFamily: 'cross',
        }));
        build();
        const goal = await baselined(spec([STRONG], [RUBRIC]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('retry');
        expect(r.perCriterion.find((c) => c.id === 'r1')?.gap).toContain('messy');
      });

      it('caps the evidence handed to each judge', async () => {
        const many: ExecutableCheck[] = ['a', 'b', 'c', 'd'].map((id) => ({
          ...STRONG,
          id,
          stdout: { op: 'contains', value: 'ok' },
        }));
        for (const c of many) {
          sandbox.results.set(c.id, runResult({ stdout: `ok ${'y'.repeat(60_000)}` }));
        }
        setPanelImpl((i) => passOutcome(i.item.id, [i.evidence[0]?.id ?? 'none']));
        build();
        const goal = await baselined(spec(many, [{ ...RUBRIC, evidence: ['check_results'] }]));
        await verifyOnce(goal);
        const total = (judgeInputs[0]?.evidence ?? []).reduce((n, e) => n + e.text.length, 0);
        expect(total).toBeLessThanOrEqual(MAX_JUDGE_EVIDENCE_CHARS);
        expect(total).toBeGreaterThan(60_000);
      });
    });
  });
});
