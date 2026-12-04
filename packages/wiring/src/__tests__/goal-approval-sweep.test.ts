import { DefaultHookRegistry } from '@ethosagent/core';
import { GoalRunner } from '@ethosagent/goal-runner';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  buildLockPayload,
  canonicalJson,
  EvidenceStore,
  GoalReviewService,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import type { AgentEvent, ExecutableCheck, VerifierSpec } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';

// P28: an approval surface (CLI, web, slash, channel) only RECORDS the decision. The REAL service and the REAL
// runner are wired together here: approving must not take a lease or start an attempt (a short-lived CLI
// process would be the run's owner and dispose it five seconds later); the host's `resumeApproved` sweep is the
// one that starts the goal, once.

const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const SPEC: VerifierSpec = { version: 1, checks: [STRONG], rubric: [], threshold: 0.8 };

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const memCas = () => {
  const blobs = new Map<string, string>();
  return {
    put: async (c: string) => (blobs.set(sha256Hex(c), c), sha256Hex(c)),
    get: async (h: string) => blobs.get(h) ?? null,
    has: async (h: string) => blobs.has(h),
    hash: (c: string) => sha256Hex(c),
    remove: async (h: string) => void blobs.delete(h),
  };
};

describe('approval records, the host sweep resumes (P28)', () => {
  let store: SQLiteGoalStore;
  let attempts: string[];
  let runner: GoalRunner;
  let service: GoalReviewService;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    attempts = [];
    service = new GoalReviewService({
      store,
      runner: {
        rejectAwaitingApproval: (id, o) => runner.rejectAwaitingApproval(id, o),
        resume: (id) => runner.resume(id),
        steer: (id, m) => runner.steer(id, m),
        finishReview: (id, d) => runner.finishReview(id, d),
      },
      evidence: new EvidenceStore({
        cas: memCas(),
        rows: store,
        allGoalIds: () => store.list().map((g) => g.id),
        terminalGoalIds: () => [],
      }),
      buildLock: async (goal, draft) => ({
        ...buildLockPayload({
          goalId: goal.id,
          goalTextSha256: sha256Hex(goal.goalText),
          spec: draft.spec,
          lockedFiles: [],
          baseline: { gitHead: null, manifestSha256: 'm' },
          sandbox: { image: 'img', imagesByDriver: {} },
          judge: { panel: [] },
        }),
        files: [],
      }),
      channelApprovers: () => new Set<string>(),
      autoApprove: 'never',
    });
    runner = new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      judgeCheck: async () => ({ pass: true, evidence: 'ok' }),
      verifier: {
        needsApproval: () => ({ outcome: 'park' }),
        autoLock: async () => false,
        approvedCheckDescriptions: () => [],
        verify: async () => ({
          score: 1,
          perCriterion: [],
          flags: [],
          decision: 'converged' as const,
          verification: 'verified' as const,
          level: 'verified' as const,
        }),
        captureBaseline: async () => {},
      },
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (sessionKey): AsyncGenerator<AgentEvent> {
        attempts.push(sessionKey);
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });
  });

  async function parkedGoal() {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'make the build print ok',
    });
    store.saveDraft({
      goalId: goal.id,
      spec: SPEC,
      draftSha256: sha256Hex(canonicalJson(SPEC)),
      draftedBy: 'agent',
      notes: null,
    });
    await runner.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await runner.whenIdle();
    const draft = store.latestDraft(goal.id);
    if (!draft) throw new Error('no draft');
    return { goal, draft };
  }

  it('approving takes no lease and starts no attempt; the sweep resumes it once', async () => {
    const { goal, draft } = await parkedGoal();
    await service.approveDraft({
      goalId: goal.id,
      rev: draft.rev,
      draftSha256: draft.draftSha256,
      actor: 'cli',
      via: 'cli',
      operator: true,
      acknowledgeWeak: false,
    });
    await runner.whenIdle();
    expect(attempts).toEqual([]);
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(store.getLock(goal.id)).not.toBeNull();
    // No lease: a stale sweep has nothing to interrupt and the goal is not "running" anywhere.
    expect(store.interruptStale(0)).toEqual([]);

    expect(await runner.resumeApproved()).toEqual([goal.id]);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(attempts).toHaveLength(1);
    // The sweep writes no second review row: the decision's audit trail is the service's.
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['approve_checks']);
    expect(await runner.resumeApproved()).toEqual([]);
  });

  it('"run unverified" is recorded, then the sweep resumes it unverified', async () => {
    const { goal } = await parkedGoal();
    await service.rejectDraft({
      goalId: goal.id,
      reason: 'just run it',
      runUnverified: true,
      actor: 'cli',
      via: 'cli',
    });
    await runner.whenIdle();
    expect(attempts).toEqual([]);
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
    expect(await runner.resumeApproved()).toEqual([goal.id]);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });
});
