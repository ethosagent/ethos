import { DefaultHookRegistry } from '@ethosagent/core';
import { GoalRunner } from '@ethosagent/goal-runner';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  type BuiltLock,
  buildLockPayload,
  canonicalJson,
  EvidenceStore,
  GoalReviewService,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import type { AgentEvent, ExecutableCheck, Goal, VerifierSpec } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';

// Why this test exists: a unit test of `GoalReviewService.autoLock` on a hand-set status once
// disagreed with the status the runner really holds when it calls the port ('running', set by
// runPlanningPhase before afterPlan). Here the REAL runner drives the REAL service through the port;
// only the LLM edges (plan, attempt) and the lock builder are stubbed.

const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const SPEC: VerifierSpec = { version: 1, checks: [STRONG], rubric: [], threshold: 0.8 };
const TEXT = 'it("a");\n';

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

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

describe('GoalRunner -> GoalReviewService.autoLock through the port', () => {
  let store: SQLiteGoalStore;
  let attempts: string[];

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    attempts = [];
  });

  let runner: () => GoalRunner;

  function wire(autoApprove: 'never' | 't0', via: 'creator' | 'auto_t0') {
    const cas = new MemCas();
    const service = new GoalReviewService({
      store,
      runner: {
        rejectAwaitingApproval: (id, o) => runner().rejectAwaitingApproval(id, o),
        resume: (id) => runner().resume(id),
        steer: (id, m) => runner().steer(id, m),
        finishReview: (id, d) => runner().finishReview(id, d),
      },
      evidence: new EvidenceStore({
        cas,
        rows: store,
        allGoalIds: () => store.list().map((g) => g.id),
        terminalGoalIds: () => [],
      }),
      buildLock: async (goal: Goal, draft): Promise<BuiltLock> => ({
        ...buildLockPayload({
          goalId: goal.id,
          goalTextSha256: sha256Hex(goal.goalText),
          spec: draft.spec,
          lockedFiles: [{ path: 'a.test.ts', sha256: sha256Hex(TEXT), bytes: TEXT.length }],
          baseline: { gitHead: null, manifestSha256: 'm' },
          sandbox: { image: 'img', imagesByDriver: {} },
          judge: { panel: [] },
        }),
        files: [{ path: 'a.test.ts', text: TEXT }],
      }),
      channelApprovers: () => new Set<string>(),
      autoApprove,
    });
    const goalRunner = new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      judgeCheck: async () => ({ pass: true, evidence: 'ok' }),
      verifier: {
        needsApproval: () => ({ outcome: 'auto_approve', via }),
        autoLock: (goal) => service.autoLock(goal.id),
        approvedCheckDescriptions: () => [],
        // The goal is locked now, so the runner verifies it through the port; this test is about the lock.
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
    runner = () => goalRunner;
    return goalRunner;
  }

  it.each([
    ['creator', 'never'],
    ['auto_t0', 't0'],
  ] as const)(
    'a %s goal locks through the real service and runs, never parked',
    async (via, mode) => {
      const goal = store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'g',
        ...(via === 'creator' ? { verifierSpec: SPEC } : {}),
      });
      if (via === 'auto_t0') {
        store.saveDraft({
          goalId: goal.id,
          spec: SPEC,
          draftSha256: sha256Hex(canonicalJson(SPEC)),
          draftedBy: 'agent',
          notes: null,
        });
      }
      const r = wire(mode, via);
      await r.startGoal(goal.id);
      await waitFor(
        () => ['completed', 'awaiting_approval'].includes(store.get(goal.id)?.status ?? ''),
        'completed or parked',
      );
      await r.whenIdle();

      const events = store.getEvents(goal.id);
      expect(JSON.stringify(events.map((e) => [e.eventType, e.payload]))).not.toContain(
        'auto_approve_failed',
      );
      expect(store.get(goal.id)?.status).toBe('completed');

      expect(store.getLock(goal.id)?.approvedVia).toBe(via);
      expect(attempts).toEqual([`goal:${goal.id}:attempt-1`]);
      expect(events.map((e) => e.eventType)).not.toContain('goal_awaiting_human');
    },
  );
});
