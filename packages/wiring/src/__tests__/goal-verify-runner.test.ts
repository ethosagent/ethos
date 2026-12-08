import { DefaultHookRegistry } from '@ethosagent/core';
import { GoalRunner, type GoalVerifierPort } from '@ethosagent/goal-runner';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import {
  type BuiltLock,
  buildLockPayload,
  type CheckRunResult,
  type CheckSandbox,
  createGoalVerifier,
  EvidenceStore,
  GoalReviewService,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import type { AgentEvent, ExecutableCheck, Goal, Logger, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';

// Why this test exists: GoalVerifierPort is declared twice, structurally (goal-runner's port, and the
// verifier's own `GoalVerifier`). Assigning the real verifier to the runner's port type here is the
// compile-time proof they still match, and the run proves the REAL runner drives the REAL verifier,
// evidence store and goal store end to end. Only the docker sandbox and the LLM edges are stubbed.

const CHECK: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const SPEC: VerifierSpec = { version: 1, checks: [CHECK], rubric: [], threshold: 0.8 };
const IMG = `img@sha256:${'b'.repeat(64)}`;
const LISTING = ['a', 'f', '644', '1', 'd', ''].join('\0');

class MemCas {
  readonly blobs = new Map<string, string>();
  async put(content: string) {
    const h = sha256Hex(content);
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

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return logger;
  },
};

const result = (over: Partial<CheckRunResult>): CheckRunResult => ({
  exitCode: 0,
  timedOut: false,
  setupFailed: false,
  setupCause: null,
  stdout: '',
  stderr: '',
  stdoutTruncated: false,
  stderrTruncated: false,
  junit: null,
  junitCause: null,
  durationMs: 1,
  attestation: null,
  ...over,
});

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('GoalRunner + createGoalVerifier + EvidenceStore + ReviewGoalStore', () => {
  it('creator-locked goal: attempt 1 fails with evidence, attempt 2 passes -> verified', async () => {
    const store = new ReviewGoalStore(':memory:');
    const cas = new MemCas();
    const evidence = new EvidenceStore({
      cas,
      rows: store,
      allGoalIds: () => store.list().map((g) => g.id),
      terminalGoalIds: () => [],
    });
    let runs = 0;
    const sandbox: CheckSandbox = {
      isAvailable: async () => true,
      manifest: async () => ({
        sha256: 'm',
        gitHead: null,
        listing: LISTING,
      }),
      diff: async () => ({ text: 'changed a\n', changedPaths: ['a'], truncated: false }),
      readFiles: async (_ws, paths) => paths.map((path) => ({ path, error: 'missing' })),
      run: async () =>
        ++runs === 1
          ? result({
              exitCode: 1,
              stdout: 'compiling...',
              stderr: 'Cannot find name x in build.ts',
            })
          : result({ stdout: 'build ok' }),
    };

    // eslint-free forward reference: the review service resumes through the runner it is wired to.
    let goalRunner: GoalRunner;
    const service = new GoalReviewService({
      store,
      runner: {
        rejectAwaitingApproval: (id, o) => goalRunner.rejectAwaitingApproval(id, o),
        finishReview: (id, d) => goalRunner.finishReview(id, d),
      },
      evidence,
      buildLock: async (goal: Goal, draft): Promise<BuiltLock> => ({
        ...buildLockPayload({
          goalId: goal.id,
          goalTextSha256: sha256Hex(goal.goalText),
          spec: draft.spec,
          lockedFiles: [],
          baseline: { gitHead: null, manifestSha256: sha256Hex(LISTING) },
          sandbox: { image: IMG, imagesByDriver: {} },
          judge: { panel: [] },
        }),
        files: [],
      }),
      channelApprovers: () => new Set<string>(),
      autoApprove: 'never',
    });

    const verifier = createGoalVerifier({
      store,
      sandbox,
      evidence,
      panel: null,
      secrets: {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
        list: async () => [],
      },
      fetch: async () => ({ ok: false, reason: 'unused', hop: 0, url: '' }),
      review: service,
      autoApprove: 'never',
      workspaceFor: () => '/work',
      workerSandboxed: () => true,
      mode: 'optional',
      smallGoalUsd: 0.5,
      skipOrigins: new Set(),
      personalities: 'all',
      images: { default: IMG, byDriver: {} },
      maxVerifySec: 30,
      logger,
    });
    // Compile-time conformance: the verifier IS the runner's port.
    const port: GoalVerifierPort = verifier;

    const messages: string[] = [];
    goalRunner = new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      verifier: port,
      verifierMode: 'optional',
      judgeCheck: async () => {
        throw new Error('the legacy judge must not run');
      },
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (_key, first): AsyncGenerator<AgentEvent> {
        messages.push(first);
        // A tool call: an attempt that runs none did no work and is not verified (goal-runner no-work.ts).
        yield { type: 'tool_start', toolCallId: 't1', toolName: 'write_file', args: {} };
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'make the build print ok',
      verifierSpec: SPEC,
    });
    await goalRunner.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await goalRunner.whenIdle();

    expect(store.get(goal.id)?.verificationLevel).toBe('verified');
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain('## Failing checks');
    expect(messages[1]).toContain('Cannot find name x in build.ts');
    expect(messages[1]).toContain('exit code must be 0 but was 1');
    const types = store.getEvents(goal.id).map((e) => e.eventType);
    expect(types.filter((t) => t === 'verify_start')).toHaveLength(2);
    expect(types.filter((t) => t === 'verify_done')).toHaveLength(2);
    // Baseline once, runner-produced; stdout/stderr per attempt; the worker summary only as a claim.
    const rows = store.listEvidence(goal.id);
    expect(rows.filter((r) => r.criterionId === 'workspace_manifest')).toHaveLength(1);
    expect(rows.filter((r) => r.kind === 'check_stdout' && r.producer === 'runner')).toHaveLength(
      2,
    );
    expect(
      rows.filter((r) => r.kind === 'worker_summary').every((r) => r.producer === 'worker'),
    ).toBe(true);
    expect(runs).toBe(2);
  });
});
