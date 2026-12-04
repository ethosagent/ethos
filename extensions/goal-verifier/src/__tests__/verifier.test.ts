import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type {
  ExecutableCheck,
  Goal,
  Logger,
  RubricItem,
  SecretsResolver,
  VerifierSpec,
} from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../canonical';
import { SandboxInspectionError } from '../docker-sandbox';
import { EvidenceStore } from '../evidence-store';
import { buildLockPayload } from '../lock';
import { serializeListing } from '../manifest-listing';
import type { JudgeInput, JudgePanel } from '../panel';
import type { CheckRunPlan, CheckRunResult, CheckSandbox, WorkspaceManifest } from '../sandbox';
import type { RubricOutcome } from '../verdict';
import {
  createGoalVerifier,
  type GoalVerifier,
  type GoalVerifierDeps,
  MAX_JUDGE_EVIDENCE_CHARS,
  VerifyAbortedError,
} from '../verifier';

const IMG = `img@sha256:${'a'.repeat(64)}`;
const LOCKED_TEXT = 'it("a", () => {});\n';

const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const WEAK: ExecutableCheck = { id: 'w1', kind: 'command', description: 'build runs', run: 'x' };
const TEST: ExecutableCheck = {
  id: 't1',
  kind: 'test',
  description: 'unit tests pass',
  run: 'pnpm vitest run --reporter=junit',
  lockFiles: ['a.test.ts'],
  report: 'junit',
};
const RUBRIC: RubricItem = {
  id: 'r1',
  description: 'The change is readable',
  weight: 1,
  evidence: ['diff', 'check_results', 'worker_summary'],
};

const spec = (checks: ExecutableCheck[], rubric: RubricItem[] = []): VerifierSpec => ({
  version: 1,
  checks,
  rubric,
  threshold: 0.8,
});

const LISTING = ['x', 'f', '644', '1', 'd', ''].join(String.fromCharCode(0));
const JUNIT_OK = '<testsuite tests="1"><testcase name="a" classname="x"/></testsuite>';

class MemCas {
  readonly blobs = new Map<string, string>();
  async put(content: string) {
    const h = this.hash(content);
    this.blobs.set(h, content);
    return h;
  }
  async get(h: string) {
    return this.blobs.get(h) ?? null;
  }
  async has(h: string) {
    return this.blobs.has(h);
  }
  hash(content: string) {
    return sha256Hex(content);
  }
  async remove(h: string) {
    this.blobs.delete(h);
  }
}

const runResult = (over: Partial<CheckRunResult> = {}): CheckRunResult => ({
  exitCode: 0,
  timedOut: false,
  setupFailed: false,
  setupCause: null,
  stdout: 'build ok',
  stderr: '',
  stdoutTruncated: false,
  stderrTruncated: false,
  junit: null,
  junitCause: null,
  durationMs: 1,
  attestation: null,
  ...over,
});

class FakeSandbox implements CheckSandbox {
  available = true;
  plans: CheckRunPlan[] = [];
  results = new Map<
    string,
    CheckRunResult | ((p: CheckRunPlan, s: AbortSignal) => Promise<CheckRunResult>)
  >();
  manifests: Array<WorkspaceManifest | Error> = [];
  manifestCalls = 0;
  diffResult: { text: string; changedPaths: string[]; truncated: boolean } | Error = {
    text: 'diff --git a/x b/x\n',
    changedPaths: ['x'],
    truncated: false,
  };
  diffCalls: Array<{ gitHead: string | null; baselineManifest: string }> = [];
  files = new Map<string, string>();
  /** A readFiles error other than 'missing' for a path (for example 'output truncated'). */
  fileErrors = new Map<string, string>();

  async isAvailable() {
    return this.available;
  }
  async run(plan: CheckRunPlan, signal: AbortSignal) {
    this.plans.push(plan);
    const r = this.results.get(plan.checkId) ?? runResult();
    return typeof r === 'function' ? r(plan, signal) : r;
  }
  async manifest() {
    const n = this.manifestCalls++;
    const m = this.manifests[Math.min(n, this.manifests.length - 1)] ?? {
      sha256: 'm1',
      gitHead: 'a'.repeat(40),
      listing: LISTING,
    };
    if (m instanceof Error) throw m;
    return m;
  }
  async diff(i: { gitHead: string | null; baselineManifest: string }) {
    this.diffCalls.push({ gitHead: i.gitHead, baselineManifest: i.baselineManifest });
    if (this.diffResult instanceof Error) throw this.diffResult;
    return this.diffResult;
  }
  async readFiles(_ws: string, paths: readonly string[]) {
    return paths.map((p) => {
      const e = this.fileErrors.get(p);
      if (e !== undefined) return { path: p, error: e };
      const c = this.files.get(p);
      return c === undefined ? { path: p, error: 'missing' } : { path: p, content: c };
    });
  }
}

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return logger;
  },
};

const passOutcome = (itemId: string, evidenceIds: string[]): RubricOutcome => ({
  itemId,
  status: 'pass',
  score: 1,
  votes: [{ alias: 'j1', family: 'openai', met: true, score: 1, rationale: 'fine', evidenceIds }],
  evidenceIds,
  judgeFamily: 'cross',
});

describe('createGoalVerifier', () => {
  let store: SQLiteGoalStore;
  let cas: MemCas;
  let evidence: EvidenceStore;
  let sandbox: FakeSandbox;
  let secrets: Map<string, string>;
  let deps: GoalVerifierDeps;
  let verifier: GoalVerifier;
  let sandboxed: boolean;
  let judgeInputs: JudgeInput[];
  let panelImpl: ((i: JudgeInput) => RubricOutcome) | null;

  const secretsResolver = (): SecretsResolver => ({
    get: async (ref) => secrets.get(ref) ?? null,
    set: async () => {},
    delete: async () => {},
    list: async () => [],
  });

  const build = (over: Partial<GoalVerifierDeps> = {}) => {
    deps = {
      store,
      sandbox,
      evidence,
      panel: panelImpl
        ? ({
            slots: [],
            judge: async (i) => {
              judgeInputs.push(i);
              return (panelImpl as (i: JudgeInput) => RubricOutcome)(i);
            },
          } satisfies JudgePanel)
        : null,
      secrets: secretsResolver(),
      fetch: vi.fn() as unknown as GoalVerifierDeps['fetch'],
      review: { autoLock: async () => true },
      autoApprove: 'never',
      workspaceFor: () => '/work/ws',
      workerSandboxed: () => sandboxed,
      mode: 'optional',
      smallGoalUsd: 0.5,
      skipOrigins: new Set(['cron']),
      personalities: 'all',
      images: { default: IMG, byDriver: {} },
      maxVerifySec: 30,
      logger,
      ...over,
    };
    verifier = createGoalVerifier(deps);
  };

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    cas = new MemCas();
    evidence = new EvidenceStore({
      cas,
      rows: store,
      allGoalIds: () => store.list().map((g) => g.id),
    });
    sandbox = new FakeSandbox();
    secrets = new Map();
    sandboxed = true;
    judgeInputs = [];
    panelImpl = null;
    build();
  });

  /** Create a goal and write its lock (and locked-file evidence) the way the review service does. */
  async function lockedGoal(
    s: VerifierSpec,
    opts: {
      goalText?: string;
      lockedText?: string;
      lockedTextSha?: string;
      image?: string;
      imagesByDriver?: Record<string, string>;
      manifestSha256?: string;
    } = {},
  ): Promise<Goal> {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'ship it',
    });
    const text = opts.lockedText ?? LOCKED_TEXT;
    const sha = opts.lockedTextSha ?? sha256Hex(text);
    const needsFile = s.checks.some((c) => c.kind === 'test');
    const built = buildLockPayload({
      goalId: goal.id,
      goalTextSha256: sha256Hex(opts.goalText ?? goal.goalText),
      spec: s,
      lockedFiles: needsFile ? [{ path: 'a.test.ts', sha256: sha, bytes: text.length }] : [],
      baseline: { gitHead: null, manifestSha256: opts.manifestSha256 ?? 'm' },
      sandbox: { image: opts.image ?? IMG, imagesByDriver: opts.imagesByDriver ?? {} },
      judge: { panel: [] },
    });
    if (needsFile) {
      await evidence.putLockedFile({ goalId: goal.id, path: 'a.test.ts', text, sha256: sha });
    }
    store.lockChecks({
      goalId: goal.id,
      payload: built.payload,
      payloadSha256: built.sha256,
      approvedBy: 'me',
      approvedVia: 'cli',
      tier: built.payload.tier,
    });
    return store.get(goal.id) as Goal;
  }

  const verifyOnce = (goal: Goal, extra: Partial<{ signal: AbortSignal; attemptN: number }> = {}) =>
    verifier.verify({
      goal,
      attemptN: extra.attemptN ?? 1,
      output: 'worker output',
      summary: 'all done, trust me',
      signal: extra.signal ?? new AbortController().signal,
    });

  async function baselined(s: VerifierSpec) {
    const goal = await lockedGoal(s);
    await verifier.captureBaseline(goal);
    return goal;
  }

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
      sandboxed = false;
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
      expect(cr?.gap).toContain('exit code 1, expected 0');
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
      it('R6 conftest added parks for review with test_infra_changed', async () => {
        sandbox.diffResult = { text: '', changedPaths: ['src/conftest.py'], truncated: false };
        const goal = await baselined(spec([STRONG]));
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.flags).toContain('test_infra_changed');
        expect(r.reviewReason).toContain('test_infra_changed');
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
        panelImpl = (i) =>
          passOutcome(
            i.item.id,
            i.evidence.filter((e) => e.producer === 'runner').map((e) => e.id),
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
        panelImpl = (i) => ({
          itemId: i.item.id,
          status: 'contested',
          score: null,
          votes: [],
          evidenceIds: [],
          judgeFamily: 'cross',
        });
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
        panelImpl = (i) => ({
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
        });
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
        panelImpl = (i) => passOutcome(i.item.id, [i.evidence[0]?.id ?? 'none']);
        build();
        const goal = await baselined(spec(many, [{ ...RUBRIC, evidence: ['check_results'] }]));
        await verifyOnce(goal);
        const total = (judgeInputs[0]?.evidence ?? []).reduce((n, e) => n + e.text.length, 0);
        expect(total).toBeLessThanOrEqual(MAX_JUDGE_EVIDENCE_CHARS);
        expect(total).toBeGreaterThan(60_000);
      });
    });
  });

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
      expect(r.reviewReason).toContain('package.json scripts changed: package.json');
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
      // With the .gitattributes path hidden too, the parsed comparison alone still catches it.
      sandbox.diffResult = { text: '', changedPaths: [], truncated: false };
      expect((await flagged(goal, 2)).flagged).toBe(true);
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

    it('adding a dependency or reordering keys is not a script change', async () => {
      const goal = await baselinedWithPackages({
        'package.json': pkg({ test: 'vitest run', build: 'tsc' }),
      });
      fake().files.set(
        'package.json',
        pkg({ build: 'tsc', test: 'vitest run' }, { devDependencies: { 'left-pad': '1' } }),
      );
      sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
      const { r, flagged: f } = await flagged(goal);
      expect(r.reviewReason).toBeUndefined();
      expect(f).toBe(false);
      expect(r.decision).toBe('converged');
    });

    it('a nested package.json with a new script is flagged; node_modules package.json is not read', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'a' }) });
      fake().files.set('web/package.json', pkg({ test: 'node forge.js' }));
      expect((await flagged(goal)).flagged).toBe(true);
    });

    it('an unparsable package.json on either side fails closed', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'a' }) });
      fake().files.set('package.json', '{ not json');
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.reviewReason).toContain('package.json unparsable');
      const g2 = await baselinedWithPackages({ 'package.json': '{ not json' });
      fake().files.set('package.json', pkg({ test: 'a' }));
      expect((await flagged(g2)).flagged).toBe(true);
    });

    it('the baseline copy is stored as a runner baseline row and a tampered copy is a lock violation', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'vitest run' }) });
      const row = store.listEvidence(goal.id, { criterionId: 'package_scripts' })[0];
      expect(row?.kind).toBe('baseline');
      expect(row?.producer).toBe('runner');
      if (!row) throw new Error('no scripts row');
      cas.blobs.set(row.contentSha256, '{"v":1,"packages":{}}');
      const r = await verifyOnce(goal);
      expect(r.flags).toContain('lock_violation');
      expect(sandbox.plans).toHaveLength(0);
    });

    it('a package.json that cannot be read at verify is flagged, never skipped', async () => {
      const goal = await baselinedWithPackages({ 'package.json': pkg({ test: 'a' }) });
      fake().fileErrors.set('package.json', 'no result');
      const { r, flagged: f } = await flagged(goal);
      expect(f).toBe(true);
      expect(r.reviewReason).toContain('could not be read');
    });

    it('a baseline with no scripts copy is flagged, never trusted', async () => {
      const goal = await lockedGoal(spec([STRONG]));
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
      expect(r.reviewReason).toContain('scripts baseline');
    });

    it('the scripts copy is written before the manifest row, so a crash between leaves the capture redoable', async () => {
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
      panelImpl = (i) => passOutcome(i.item.id, ['x']);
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
      panelImpl = (i) => ({
        itemId: i.item.id,
        status: 'pass',
        score: 1,
        votes: [],
        evidenceIds: [row.id],
        judgeFamily: 'cross',
      });
      build();
      await expect(verifyOnce(goal)).rejects.toMatchObject({ code: 'evidence_provenance' });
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
      panelImpl = (i) => ({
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
      });
      build();
      const goal = await baselined(spec([STRONG], [RUBRIC]));
      const r = await verifyOnce(goal);
      const cr = r.perCriterion.find((c) => c.id === 'r1');
      expect(cr?.gap).toContain('found');
      expect(JSON.stringify(r)).not.toContain('AKIAIOSFODNN7EXAMPLE');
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

  describe('needsApproval', () => {
    const goalOf = (over: Partial<Parameters<typeof store.create>[0]> = {}) =>
      store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'g',
        ...over,
      });
    const draft = (goalId: string, by: 'agent' | 'creator' = 'agent', c = STRONG) =>
      store.saveDraft({
        goalId,
        spec: spec([c]),
        draftSha256: sha256Hex(JSON.stringify(spec([c]))),
        draftedBy: by,
        notes: null,
      });

    it('mode off skips with no reason', () => {
      build({ mode: 'off' });
      expect(verifier.needsApproval(goalOf())).toEqual({ outcome: 'skip' });
    });

    it('a goal that already has a lock skips with no reason', async () => {
      const goal = await lockedGoal(spec([STRONG]));
      expect(verifier.needsApproval(goal)).toEqual({ outcome: 'skip' });
    });

    it('a personality outside the list skips with no reason', () => {
      build({ personalities: new Set(['other']) });
      expect(verifier.needsApproval(goalOf())).toEqual({ outcome: 'skip' });
    });

    it('optional mode skips small, creator-opt-out and listed-origin goals with a reason', () => {
      expect(verifier.needsApproval(goalOf({ verify: false }))).toEqual({
        outcome: 'skip',
        reason: 'creator',
      });
      expect(verifier.needsApproval(goalOf({ maxAttempts: 1, maxCostUsd: 0.25 }))).toEqual({
        outcome: 'skip',
        reason: 'small',
      });
      expect(verifier.needsApproval(goalOf({ origin: 'cron' }))).toEqual({
        outcome: 'skip',
        reason: 'origin',
      });
    });

    it('required mode never skips', () => {
      build({ mode: 'required' });
      const g = goalOf({ verify: false, maxAttempts: 1, maxCostUsd: 0.1 });
      expect(verifier.needsApproval(g).outcome).toBe('park');
    });

    it('no draft parks; an agent draft parks with its tier; a creator draft auto-approves', () => {
      const a = goalOf();
      expect(verifier.needsApproval(a)).toMatchObject({ outcome: 'park' });
      draft(a.id, 'agent');
      expect(verifier.needsApproval(a)).toEqual({ outcome: 'park', tier: 'T0' });
      const b = goalOf();
      draft(b.id, 'creator');
      expect(verifier.needsApproval(b)).toEqual({ outcome: 'auto_approve', via: 'creator' });
    });

    it('autoApprove t0 auto-approves a strong T0 agent draft', () => {
      build({ autoApprove: 't0' });
      const g = goalOf();
      draft(g.id, 'agent');
      expect(verifier.needsApproval(g)).toEqual({ outcome: 'auto_approve', via: 'auto_t0' });
    });

    it('autoLock delegates to the review service by goal id', async () => {
      const autoLock = vi.fn(async () => true);
      build({ review: { autoLock } });
      const g = goalOf();
      expect(await verifier.autoLock(g)).toBe(true);
      expect(autoLock).toHaveBeenCalledWith(g.id);
    });

    it('approvedCheckDescriptions is empty with no lock and lists the locked criteria after', async () => {
      const bare = goalOf();
      expect(verifier.approvedCheckDescriptions(bare)).toEqual([]);
      const goal = await lockedGoal(spec([STRONG], [RUBRIC]));
      expect(verifier.approvedCheckDescriptions(goal)).toEqual([
        'build prints ok',
        'The change is readable',
      ]);
    });
  });
});
