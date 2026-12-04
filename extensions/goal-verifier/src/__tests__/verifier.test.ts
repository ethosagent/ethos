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
import { parseListing, serializeListing } from '../manifest-listing';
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
    return this.bound(m);
  }
  /**
   * The real listing digests a regular file by its content. A test entry with the placeholder digest 'd' is
   * given the sha256 of the file's current content (the file's absence keeps the placeholder), so a test
   * that only edits `files` sees the listing a real sandbox would produce at that moment.
   */
  bound(m: WorkspaceManifest): WorkspaceManifest {
    if (!m.listing.endsWith('\0')) return m; // empty or deliberately malformed: leave it alone
    const entries = parseListing(m.listing).map((e) => {
      const c = this.files.get(e.path);
      return e.type === 'f' && e.digest === 'd' && c !== undefined
        ? { ...e, digest: sha256Hex(c) }
        : e;
    });
    return { ...m, listing: serializeListing(entries) };
  }
  async diff(i: { gitHead: string | null; baselineManifest: string }) {
    this.diffCalls.push({ gitHead: i.gitHead, baselineManifest: i.baselineManifest });
    if (this.diffResult instanceof Error) throw this.diffResult;
    return this.diffResult;
  }
  /** Every readFiles call's paths, in order. */
  readCalls: string[][] = [];
  async readFiles(_ws: string, paths: readonly string[]) {
    this.readCalls.push([...paths]);
    return paths.map((p, n) => {
      // The real sandbox answers at most 100 paths per call (docker-sandbox.ts MAX_READ_PATHS).
      if (n >= 100) return { path: p, error: 'too many paths in one call' };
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
      terminalGoalIds: () => [],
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
    // The lock records the sha256 of the listing the baseline will capture: the sandbox's first manifest.
    const firstManifest = sandbox.manifests[0];
    const baselineListing =
      firstManifest && !(firstManifest instanceof Error)
        ? (sandbox as FakeSandbox).bound(firstManifest).listing
        : LISTING;
    const built = buildLockPayload({
      goalId: goal.id,
      goalTextSha256: sha256Hex(opts.goalText ?? goal.goalText),
      spec: s,
      lockedFiles: needsFile ? [{ path: 'a.test.ts', sha256: sha, bytes: text.length }] : [],
      baseline: {
        gitHead: null,
        manifestSha256: opts.manifestSha256 ?? sha256Hex(baselineListing),
      },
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

      it('I-C a genuine report over the 1 MiB cap is unverifiable, not a worker fail', async () => {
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
  describe('D3 fix round 4', () => {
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
    const BASE = pk({ test: 'vitest run' });

    // Item 1: every re-read is bound to the digest the after-manifest listing recorded for that path.
    describe('package manifest reads are bound to the after-manifest listing', () => {
      const timeline = (afterDigest: string) => {
        sandbox.manifests = [
          {
            sha256: 'm0',
            gitHead: null,
            listing: serializeListing([ent('package.json', 'f', sha256Hex(BASE))]),
          },
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([ent('package.json', 'f', afterDigest)]),
          },
        ];
        fake().files.set('package.json', BASE);
      };

      it('PT1 forged while the checks ran, restored to baseline plus one space before the diff: unverifiable', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        fake().files.set('package.json', `${BASE} `);
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
        expect(r.perCriterion[0]?.evidence).toContain('workspace changed during verification');
      });

      it('PT2 reverted to the exact baseline between the after-manifest and the diff: unverifiable', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        sandbox.diffResult = { text: '', changedPaths: [], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.decision).toBe('review');
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
      });

      it('a re-read whose path the after-manifest does not list is unverifiable', async () => {
        timeline(sha256Hex(BASE));
        const goal = await baselined(spec([STRONG]));
        sandbox.manifests = [
          sandbox.manifests[0] as WorkspaceManifest,
          { sha256: 'm1', gitHead: null, listing: serializeListing([ent('other.txt')]) },
        ];
        fake().manifestCalls = 1;
        fake().files.set('package.json', pk({ test: 'x' }));
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
      });

      it('a package.json deleted after the after-manifest listed it is unverifiable', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        fake().files.delete('package.json');
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(r.perCriterion[0]?.status).toBe('unverifiable');
      });

      it('a read that matches its listing digest keeps the verdict (an honest edit is flagged, not demoted)', async () => {
        timeline(sha256Hex(pk({ test: 'node forge.js' })));
        const goal = await baselined(spec([STRONG]));
        fake().files.set('package.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = { text: '', changedPaths: ['package.json'], truncated: false };
        const r = await verifyOnce(goal);
        expect(isFlagged(r)).toBe(true);
        expect(r.perCriterion[0]?.status).toBe('pass');
      });
    });

    // Item 2: a symlinked manifest is followed only to a regular file the baseline listed.
    describe('symlinked package.json fails closed unless it targets a listed regular file', () => {
      const flaggedWith = (r: { flags?: readonly string[]; reviewReason?: string }) => {
        expect(isFlagged(r)).toBe(true);
        expect(r.reviewReason).toContain(
          'package.json symlink target cannot be followed: package.json',
        );
      };

      it('PS1 a chain package.json -> a.json -> b.json is flagged even when only b.json changes', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('a.json', 'l', 'b.json'),
              ent('b.json'),
              ent('package.json', 'l', 'a.json'),
            ]),
          },
        ];
        fake().files.set('b.json', BASE);
        fake().fileErrors.set('a.json', 'symlink');
        fake().fileErrors.set('package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        fake().files.set('b.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = { text: '', changedPaths: ['b.json'], truncated: false };
        flaggedWith(await verifyOnce(goal));
      });

      it('PS2 a target reached through a symlinked directory is flagged even when only the real file changes', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('cfg', 'l', 'config'),
              ent('config', 'd', ''),
              ent('config/base.json'),
              ent('package.json', 'l', 'cfg/base.json'),
            ]),
          },
        ];
        fake().files.set('cfg/base.json', BASE);
        fake().fileErrors.set('package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        fake().files.set('config/base.json', pk({ test: 'node forge.js' }));
        sandbox.diffResult = { text: '', changedPaths: ['config/base.json'], truncated: false };
        flaggedWith(await verifyOnce(goal));
      });

      it('a dangling link and a link to a directory are flagged on every attempt', async () => {
        sandbox.manifests = [
          {
            sha256: 'm1',
            gitHead: null,
            listing: serializeListing([
              ent('dir', 'd', ''),
              ent('package.json', 'l', 'dir'),
              ent('w/package.json', 'l', 'gone.json'),
            ]),
          },
        ];
        fake().fileErrors.set('package.json', 'symlink');
        fake().fileErrors.set('w/package.json', 'symlink');
        const goal = await baselined(spec([STRONG]));
        sandbox.diffResult = { text: '', changedPaths: ['x.txt'], truncated: false };
        const r = await verifyOnce(goal);
        expect(isFlagged(r)).toBe(true);
        expect(r.reviewReason).toContain(
          'package.json symlink target cannot be followed: w/package.json',
        );
      });
    });
  });
});
