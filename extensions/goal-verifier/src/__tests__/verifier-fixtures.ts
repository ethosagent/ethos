import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type {
  ExecutableCheck,
  Goal,
  Logger,
  RubricItem,
  SecretsResolver,
  VerifierSpec,
} from '@ethosagent/types';
import { beforeEach, vi } from 'vitest';
import { sha256Hex } from '../canonical';
import { EvidenceStore } from '../evidence-store';
import { buildLockPayload } from '../lock';
import { parseListing, serializeListing } from '../manifest-listing';
import type { JudgeInput, JudgePanel } from '../panel';
import type { CheckRunPlan, CheckRunResult, CheckSandbox, WorkspaceManifest } from '../sandbox';
import type { RubricOutcome } from '../verdict';
import { createGoalVerifier, type GoalVerifier, type GoalVerifierDeps } from '../verifier';

export const IMG = `img@sha256:${'a'.repeat(64)}`;

export const LOCKED_TEXT = 'it("a", () => {});\n';

export const STRONG: Extract<ExecutableCheck, { kind: 'command' }> = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};

export const WEAK: Extract<ExecutableCheck, { kind: 'command' }> = {
  id: 'w1',
  kind: 'command',
  description: 'build runs',
  run: 'x',
};

export const TEST: Extract<ExecutableCheck, { kind: 'test' }> = {
  id: 't1',
  kind: 'test',
  description: 'unit tests pass',
  run: 'pnpm vitest run --reporter=junit',
  lockFiles: ['a.test.ts'],
  report: 'junit',
};

export const RUBRIC: RubricItem = {
  id: 'r1',
  description: 'The change is readable',
  weight: 1,
  evidence: ['diff', 'check_results', 'worker_summary'],
};

export const spec = (checks: ExecutableCheck[], rubric: RubricItem[] = []): VerifierSpec => ({
  version: 1,
  checks,
  rubric,
  threshold: 0.8,
});

export const LISTING = ['x', 'f', '644', '1', 'd', ''].join(String.fromCharCode(0));

export const JUNIT_OK = '<testsuite tests="1"><testcase name="a" classname="x"/></testsuite>';

export class MemCas {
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

export const runResult = (over: Partial<CheckRunResult> = {}): CheckRunResult => ({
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

export class FakeSandbox implements CheckSandbox {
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

export const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return logger;
  },
};

export const passOutcome = (itemId: string, evidenceIds: string[]): RubricOutcome => ({
  itemId,
  status: 'pass',
  score: 1,
  votes: [{ alias: 'j1', family: 'openai', met: true, score: 1, rationale: 'fine', evidenceIds }],
  evidenceIds,
  judgeFamily: 'cross',
});

export let store: SQLiteGoalStore;

export let cas: MemCas;

export let evidence: EvidenceStore;

export let sandbox: FakeSandbox;

export let secrets: Map<string, string>;

export let deps: GoalVerifierDeps;

export let verifier: GoalVerifier;

export let sandboxed: boolean;

export let judgeInputs: JudgeInput[];

export let panelImpl: ((i: JudgeInput) => RubricOutcome) | null;

export const secretsResolver = (): SecretsResolver => ({
  get: async (ref) => secrets.get(ref) ?? null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
});

export const build = (over: Partial<GoalVerifierDeps> = {}) => {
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

/** Create a goal and write its lock (and locked-file evidence) the way the review service does. */
export async function lockedGoal(
  s: VerifierSpec,
  opts: {
    goalText?: string;
    lockedText?: string;
    lockedTextSha?: string;
    image?: string;
    imagesByDriver?: Record<string, string>;
    manifestSha256?: string;
    /** The locked files, when the default (`a.test.ts` for a test check, none otherwise) is not what the spec stages. */
    lockedPaths?: string[];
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
  const lockedPaths =
    opts.lockedPaths ?? (s.checks.some((c) => c.kind === 'test') ? ['a.test.ts'] : []);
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
    lockedFiles: lockedPaths.map((path) => ({ path, sha256: sha, bytes: text.length })),
    baseline: {
      gitHead: null,
      manifestSha256: opts.manifestSha256 ?? sha256Hex(baselineListing),
    },
    sandbox: { image: opts.image ?? IMG, imagesByDriver: opts.imagesByDriver ?? {} },
    judge: { panel: [] },
  });
  for (const path of lockedPaths) {
    await evidence.putLockedFile({ goalId: goal.id, path, text, sha256: sha });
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

export const verifyOnce = (
  goal: Goal,
  extra: Partial<{ signal: AbortSignal; attemptN: number }> = {},
) =>
  verifier.verify({
    goal,
    attemptN: extra.attemptN ?? 1,
    output: 'worker output',
    summary: 'all done, trust me',
    signal: extra.signal ?? new AbortController().signal,
  });

export async function baselined(s: VerifierSpec, opts: Parameters<typeof lockedGoal>[1] = {}) {
  const goal = await lockedGoal(s, opts);
  await verifier.captureBaseline(goal);
  return goal;
}

/**
 * `baselined` for a spec whose lock stages a file, as a test check does. A test-infra change raises
 * `test_infra_changed`, `deps_changed` or `runner_config_changed` only then; without a locked file it is
 * `infra_changed` (`infraFlags`, infra-flags.ts).
 */
export const baselinedAnchored = (s: VerifierSpec) => baselined(s, { lockedPaths: ['a.test.ts'] });

/** A test-infra flag that sends an anchored verdict to review: tamper or one of `INFRA_REVIEW_FLAGS`. */
export const infraFlagged = (r: { flags?: readonly string[] }): boolean =>
  (r.flags ?? []).some((f) =>
    ['test_infra_changed', 'deps_changed', 'runner_config_changed'].includes(f),
  );

export const setSandboxed = (v: boolean): void => {
  sandboxed = v;
};
export const setPanelImpl = (f: ((i: JudgeInput) => RubricOutcome) | null): void => {
  panelImpl = f;
};

export function useVerifierHarness(): void {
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
}
