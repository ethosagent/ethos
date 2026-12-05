import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../canonical';
import { SandboxInspectionError } from '../docker-sandbox';
import { serializeListing } from '../manifest-listing';
import type { GoalVerifierDeps } from '../verifier';
import {
  baselined,
  build,
  cas,
  evidence,
  type FakeSandbox,
  IMG,
  judgeInputs,
  LISTING,
  lockedGoal,
  passOutcome,
  RUBRIC,
  runResult,
  STRONG,
  sandbox,
  secrets,
  setPanelImpl,
  spec,
  store,
  useVerifierHarness,
  verifier,
  verifyOnce,
} from './verifier-fixtures';

describe('createGoalVerifier', () => {
  useVerifierHarness();

  describe('the baseline is outside the goal evidence budget (P23)', () => {
    it('a huge workspace listing does not turn later stdout evidence into stubs', async () => {
      const big = serializeListing(
        Array.from({ length: 40 }, (_, n) => ({
          path: `p${n}${'x'.repeat(1_000_000)}`,
          type: 'f',
          mode: '644',
          size: '1',
          digest: 'd',
        })),
      );
      sandbox.manifests = [{ sha256: 'm1', gitHead: null, listing: big }];
      const goal = await baselined(spec([STRONG]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('converged');
      const rows = store.listEvidence(goal.id, { attemptN: 1 });
      expect(rows.length).toBeGreaterThan(2);
      expect(rows.some((x) => x.truncated)).toBe(false);
      const stdout = rows.find((x) => x.kind === 'check_stdout');
      expect(await cas.get(stdout?.contentSha256 ?? '')).toBe('build ok');
    });
  });

  describe('pins on verdict-integrity decisions', () => {
    const FILE: ExecutableCheck = {
      id: 'f1',
      kind: 'file',
      description: 'file check',
      path: 'out.txt',
      exists: true,
    };
    const fake = () => sandbox as FakeSandbox;

    it('V40 a file check with exists:false fails when the file is present', async () => {
      fake().files.set('out.txt', 'here');
      const goal = await baselined(spec([{ ...FILE, exists: false }]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('retry');
      expect(r.perCriterion[0]?.evidence).toContain('exists');
    });

    it('V41 a file the sandbox could not read in full is unverifiable', async () => {
      fake().fileErrors.set('out.txt', 'output truncated');
      const goal = await baselined(spec([FILE]));
      const r = await verifyOnce(goal);
      expect(r.perCriterion[0]?.status).toBe('unverifiable');
      expect(r.decision).toBe('review');
    });

    it('V42 a file cut at maxBytes is never evaluated as whole', async () => {
      fake().files.set('out.txt', 'abcdef');
      const cut: ExecutableCheck = {
        ...FILE,
        maxBytes: 3,
        content: { op: 'equals', value: 'abc' },
      };
      const goal = await baselined(spec([cut]));
      expect((await verifyOnce(goal)).decision).toBe('retry');
    });

    it('V46 a sql query with a non-zero exit fails even when its output would satisfy the matcher', async () => {
      secrets.set('DB', 'file:/x.db');
      const sql: ExecutableCheck = {
        id: 's1',
        kind: 'sql',
        description: 'no errors',
        driver: 'sqlite',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
        dsn: '${secrets:DB}',
        query: 'select 1',
        expect: { op: 'not_contains', value: 'FATAL' },
      };
      sandbox.results.set('s1', runResult({ exitCode: 1, stdout: 'fine' }));
      const goal = await lockedGoal(spec([sql]), { imagesByDriver: { sqlite: IMG } });
      await verifier.captureBaseline(goal);
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('retry');
      expect(r.perCriterion[0]?.evidence).toContain('the query failed');
    });

    it('V7 a truncated stderr fails a stderr matcher', async () => {
      const cmd: ExecutableCheck = { ...STRONG, stderr: { op: 'not_contains', value: 'FATAL' } };
      sandbox.results.set('c1', runResult({ stderr: 'quiet', stderrTruncated: true }));
      const goal = await baselined(spec([cmd]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('retry');
      expect(r.perCriterion[0]?.evidence).toContain('stderr');
    });

    it('V8 a truncated sql result fails the matcher', async () => {
      secrets.set('DB', 'file:/x.db');
      const sql: ExecutableCheck = {
        id: 's1',
        kind: 'sql',
        description: 'no errors',
        driver: 'sqlite',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
        dsn: '${secrets:DB}',
        query: 'select 1',
        expect: { op: 'not_contains', value: 'FATAL' },
      };
      sandbox.results.set('s1', runResult({ stdout: 'fine', stdoutTruncated: true }));
      const goal = await lockedGoal(spec([sql]), { imagesByDriver: { sqlite: IMG } });
      await verifier.captureBaseline(goal);
      expect((await verifyOnce(goal)).decision).toBe('retry');
    });

    it('V9 an http body cut at the byte ceiling fails a body matcher', async () => {
      const http: ExecutableCheck = {
        id: 'h1',
        kind: 'http',
        description: 'no error page',
        method: 'GET',
        url: 'https://example.com/health',
        expectStatus: 200,
        body_match: { op: 'not_contains', value: 'FATAL' },
      };
      const fetchFn = vi.fn(async () => ({
        ok: true as const,
        response: new Response('a'.repeat(1024 * 1024 + 10), { status: 200 }),
        hop: 0,
        url: 'https://example.com/health',
      }));
      build({ fetch: fetchFn as unknown as GoalVerifierDeps['fetch'] });
      const goal = await baselined(spec([http]));
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('retry');
    });

    it('V51 a workspace that cannot be re-inspected after the checks demotes the passes', async () => {
      const goal = await baselined(spec([STRONG]));
      sandbox.manifests = [
        { sha256: 'before', gitHead: null, listing: LISTING },
        new SandboxInspectionError('listing too big', 'limit'),
      ];
      sandbox.manifestCalls = 0;
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('review');
      expect(r.perCriterion[0]?.status).toBe('unverifiable');
      expect(r.perCriterion[0]?.evidence).toContain('re-inspected');
    });

    it('V53 a workspace-caused failure before the checks is a fail, not unverifiable', async () => {
      const goal = await baselined(spec([STRONG]));
      sandbox.manifests = [new SandboxInspectionError('unreadable entries', 'workspace')];
      sandbox.manifestCalls = 0;
      const r = await verifyOnce(goal);
      expect(r.decision).toBe('retry');
      expect(r.perCriterion[0]?.status).toBe('fail');
      expect(sandbox.plans).toHaveLength(0);
    });

    it('V35 a workspace change demotes passes only: a genuine fail stays a fail', async () => {
      const c2: ExecutableCheck = { ...STRONG, id: 'c2' };
      sandbox.results.set('c1', runResult({ exitCode: 2 }));
      const goal = await baselined(spec([STRONG, c2]));
      sandbox.manifests = [
        { sha256: 'before', gitHead: null, listing: LISTING },
        { sha256: 'after', gitHead: null, listing: LISTING },
      ];
      sandbox.manifestCalls = 0;
      const r = await verifyOnce(goal);
      expect(r.perCriterion.map((c) => c.status)).toEqual(['fail', 'unverifiable']);
    });

    it('V23 the FIRST baseline row wins: an appended row cannot replace it', async () => {
      const goal = await baselined(spec([STRONG]));
      const forged = JSON.stringify({ v: 1, gitHead: null, listing: 'forged-listing' });
      await evidence.putLockedFile({
        goalId: goal.id,
        path: '(workspace baseline)',
        text: forged,
        sha256: sha256Hex(forged),
        criterionId: 'workspace_manifest',
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
      await verifyOnce(goal);
      expect(sandbox.diffCalls[0]?.baselineManifest).toBe(LISTING);
    });

    it('V27 a rubric is not judged when nothing could be inspected', async () => {
      setPanelImpl((i) => passOutcome(i.item.id, ['x']));
      build();
      sandbox.available = false;
      const goal = await baselined(spec([STRONG], [RUBRIC]));
      const r = await verifyOnce(goal);
      expect(judgeInputs).toHaveLength(0);
      expect(r.perCriterion.find((c) => c.id === 'r1')?.status).toBe('unverifiable');
    });

    it("V26 a prior attempt's judge row cannot prove this attempt's rubric pass", async () => {
      const goal = await baselined(spec([STRONG], [RUBRIC]));
      const row = store.appendEvidence({
        goalId: goal.id,
        attemptN: 0,
        criterionId: 'r1',
        kind: 'judge_rationale',
        producer: 'judge',
        contentSha256: 'e'.repeat(64),
        bytes: 1,
        mime: 'text/plain',
        redacted: false,
        truncated: false,
      });
      setPanelImpl((i) => ({
        itemId: i.item.id,
        status: 'pass',
        score: 1,
        votes: [],
        evidenceIds: [row.id],
        judgeFamily: 'cross',
      }));
      build();
      await expect(verifyOnce(goal)).rejects.toMatchObject({ code: 'evidence_provenance' });
    });
  });
});
