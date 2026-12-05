import type { Goal, GoalCheckDraft, GoalCheckLock, SessionStore } from '@ethosagent/types';
import { DisposerStack } from '@ethosagent/wiring';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewFace, wireGoals } from '../features/goals/wire-goals';
import {
  composedStatus,
  InMemoryGoalStore,
  recordingExecutor,
} from '../services/__tests__/in-memory-goals';
import { GoalReviewWebService } from '../services/goal-review.service';
import type { GoalsBackend } from '../services/goals.service';

// The web API builds its goal surfaces in ONE place (features/goals/wire-goals.ts): the review face and the
// resume sweep must resolve a goal's owning loop with the same `goalsFor` the goals service uses.

const lock = { payloadSha256: 'p' } as unknown as GoalCheckLock;

function backend(store: InMemoryGoalStore, resumed: string[], approved: string[]): GoalsBackend {
  return {
    store,
    executor: {
      ...recordingExecutor({ canExecute: true }),
      resumeApproved: async (owns) => {
        for (const g of store.list({ status: 'awaiting_approval' })) {
          if (!owns || owns(g)) resumed.push(g.id);
        }
        return [];
      },
    },
    review: {
      approveDraft: vi.fn(async (i) => (approved.push(i.goalId), lock)),
      rejectDraft: vi.fn(async () => ({}) as Goal),
      decideReview: vi.fn(async () => ({}) as Goal),
      markReviewStarted: vi.fn(),
      reopen: vi.fn(async () => ({}) as Goal),
    },
  };
}

describe('wireGoals', () => {
  const disposers: DisposerStack[] = [];
  afterEach(async () => {
    for (const d of disposers) await d.dispose();
    disposers.length = 0;
    vi.useRealTimers();
  });

  function setup(intervalMs = 1000) {
    const store = new InMemoryGoalStore();
    const mainResumed: string[] = [];
    const teamResumed: string[] = [];
    const mainApproved: string[] = [];
    const teamApproved: string[] = [];
    const main = {
      ...backend(store, mainResumed, mainApproved),
      verification: {
        latestDraft: () => null,
        getLock: () => null,
        listEvidence: () => [],
        saveDraft: vi.fn() as never,
      },
      dockerAvailable: async () => true,
      composed: { ...composedStatus, configuredDrivers: () => new Set<string>() },
    };
    const team = backend(store, teamResumed, teamApproved);
    const g = store.create({
      userId: 'u',
      personalityId: 'team-p',
      origin: 'cli',
      title: 't',
      goalText: 'x',
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const stack = new DisposerStack();
    disposers.push(stack);
    const wired = wireGoals(
      { goals: main, sessionStore: {} as SessionStore },
      stack,
      { goalCheckCommandsAllowed: async () => false },
      async (pid) => (pid === 'team-p' ? team : undefined),
      intervalMs,
    );
    return { g, wired, mainResumed, teamResumed, mainApproved, teamApproved };
  }

  it('reviews and resumes a team goal on the team loop, never the main one', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.wired.goalReview?.approve({ id: s.g.id, rev: 1, draftSha256: 'x' });
    expect(s.teamApproved).toEqual([s.g.id]);
    expect(s.mainApproved).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.teamResumed).toEqual([s.g.id]);
    expect(s.mainResumed).toEqual([]);
  });

  it('sweeps approved goals at start-up and on a timer, and stops with the host', async () => {
    vi.useFakeTimers();
    const s = setup(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.teamResumed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.teamResumed).toHaveLength(3);
    await disposers[0]?.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.teamResumed).toHaveLength(3);
  });
});

describe('reviewFace', () => {
  const draft = {
    goalId: 'g1',
    rev: 2,
    draftSha256: 'x'.repeat(64),
    draftedBy: 'agent',
    notes: null,
    createdAt: 1,
    spec: {
      version: 1,
      checks: [
        {
          id: 'c1',
          kind: 'command',
          description: 'build prints ok',
          run: 'pnpm build',
          stdout: { op: 'contains', value: 'ok' },
        },
      ],
      rubric: [],
      threshold: 0.8,
    },
  } as unknown as GoalCheckDraft;

  it('is undefined when wiring composed no verification (mode off): the RPCs keep answering NOT_CONFIGURED', () => {
    const store = new InMemoryGoalStore();
    expect(
      reviewFace({ store, executor: recordingExecutor({ canExecute: true }) }),
    ).toBeUndefined();
    expect(reviewFace(undefined)).toBeUndefined();
  });

  it('builds a GoalReviewWebService over the composed review service, store and docker probe', async () => {
    const store = new InMemoryGoalStore();
    const g = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'x',
    });
    const approveDraft = vi.fn(async () => lock);
    const web = reviewFace({
      store,
      executor: recordingExecutor({ canExecute: true }),
      verification: {
        latestDraft: () => ({ ...draft, goalId: g.id }),
        getLock: () => null,
        listEvidence: () => [],
        saveDraft: vi.fn() as never,
      },
      review: {
        approveDraft,
        rejectDraft: vi.fn(),
        decideReview: vi.fn(),
        markReviewStarted: vi.fn(),
        reopen: vi.fn(),
      },
      dockerAvailable: async () => false,
      composed: { ...composedStatus, configuredDrivers: () => new Set(['postgres']) },
    });
    expect(web).toBeInstanceOf(GoalReviewWebService);
    // The docker probe reaches the card's warnings, the review service reaches approve.
    expect((await web?.get(g.id))?.warnings).toContain('docker_unavailable');
    await web?.approve({ id: g.id, rev: 2, draftSha256: 'x'.repeat(64) });
    expect(approveDraft).toHaveBeenCalledWith(
      expect.objectContaining({ goalId: g.id, via: 'web', operator: true }),
    );
  });

  it('history face (verifier off) does not warn docker_unavailable: no probe ran, and nothing can be approved', async () => {
    const store = new InMemoryGoalStore();
    const g = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'x',
    });
    const web = reviewFace({
      store,
      executor: recordingExecutor({ canExecute: true }),
      history: {
        verification: {
          latestDraft: () => ({ ...draft, goalId: g.id }),
          getLock: () => null,
          listEvidence: () => [],
          saveDraft: vi.fn() as never,
        },
        review: {
          approveDraft: vi.fn(),
          rejectDraft: vi.fn(),
          decideReview: vi.fn(),
          markReviewStarted: vi.fn(),
          reopen: vi.fn(),
        },
        evidence: { read: vi.fn() },
      },
    });
    expect((await web?.get(g.id))?.warnings).not.toContain('docker_unavailable');
  });

  // The page's reads reach the browser only through this spread; a lost `composed.evidence` is a silent 503.
  describe('evidence and reopen', () => {
    const evRow = {
      id: 'e1',
      goalId: 'g1' as string,
      attemptN: 1,
      criterionId: 'c1',
      kind: 'check_stdout',
      producer: 'runner',
      contentSha256: 'a'.repeat(64),
      bytes: 2,
      mime: 'text/plain',
      redacted: false,
      truncated: false,
      createdAt: 1,
      purgedAt: null,
    } as const;
    const verification = (rows: readonly (typeof evRow)[]) => ({
      latestDraft: () => null,
      getLock: () => null,
      listEvidence: () => [...rows],
      saveDraft: vi.fn() as never,
    });
    const review = (reopen: () => Goal) => ({
      approveDraft: vi.fn(),
      rejectDraft: vi.fn(),
      decideReview: vi.fn(),
      markReviewStarted: vi.fn(),
      reopen,
    });

    it('reads evidence bytes through composed.evidence', async () => {
      const store = new InMemoryGoalStore();
      const g = store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'x',
      });
      const read = vi.fn(async () => ({ text: 'from the reader' }));
      const web = reviewFace({
        store,
        executor: recordingExecutor({ canExecute: true }),
        verification: verification([{ ...evRow, goalId: g.id }]),
        review: review(vi.fn()),
        dockerAvailable: async () => true,
        composed: { ...composedStatus, configuredDrivers: () => new Set(), evidence: { read } },
      });
      const out = await web?.evidenceGet({ id: g.id, evidenceId: 'e1' });
      expect(out?.text).toBe('from the reader');
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1' }), { operator: true });
    });

    it('P29: with the verifier off (history only) past evidence reads and reopen records', async () => {
      const store = new InMemoryGoalStore();
      const g = store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'x',
      });
      const reopen = vi.fn(() => g);
      const read = vi.fn(async () => ({ text: 'old verdict bytes' }));
      const web = reviewFace({
        store,
        executor: recordingExecutor({ canExecute: true }),
        // No `review`, `dockerAvailable` or `composed`: exactly what wiring hands out at mode off.
        history: {
          verification: verification([{ ...evRow, goalId: g.id }]),
          review: review(reopen),
          evidence: { read },
        },
      });
      expect(web).toBeInstanceOf(GoalReviewWebService);
      expect((await web?.evidenceList({ id: g.id }))?.rows).toHaveLength(1);
      expect((await web?.evidenceGet({ id: g.id, evidenceId: 'e1' }))?.text).toBe(
        'old verdict bytes',
      );
      await web?.reopen({ id: g.id, reason: 'not done' });
      expect(reopen).toHaveBeenCalledWith(
        expect.objectContaining({ goalId: g.id, reason: 'not done', via: 'web' }),
      );
    });
  });
});
