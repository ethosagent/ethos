import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import type { AgentEvent, Goal, GoalAwaitingHumanPayload } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner, type GoalRunnerConfig } from '../index';
import { GOAL_DRAFTING_PARAGRAPH } from '../prompts';
import type { GoalApprovalDecision, GoalVerifierPort } from '../verifier-port';
import { passJudge } from './helpers/judges';

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function port(
  decision: GoalApprovalDecision,
  extra: Partial<GoalVerifierPort> = {},
): GoalVerifierPort & { captureBaseline: ReturnType<typeof vi.fn> } {
  const captureBaseline = vi.fn(async (_goal: Goal) => {});
  return {
    needsApproval: () => decision,
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    verify: async () => {
      throw new Error('verify is not part of C2');
    },
    ...extra,
    captureBaseline,
  };
}

describe('GoalRunner approval park', () => {
  let store: SQLiteGoalStore;
  let hooks: DefaultHookRegistry;
  let attempts: Array<{ sessionKey: string; firstMessage: string }>;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    hooks = new DefaultHookRegistry();
    attempts = [];
  });

  const make = () =>
    store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'Ship it',
      goalText: 'Do the thing',
    });

  function runner(verifier?: GoalVerifierPort, extra: Partial<GoalRunnerConfig> = {}): GoalRunner {
    return new GoalRunner({
      store,
      hooks,
      judgeCheck: passJudge,
      ...(verifier ? { verifier } : {}),
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (sessionKey, firstMessage): AsyncGenerator<AgentEvent> {
        attempts.push({ sessionKey, firstMessage });
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
      ...extra,
    });
  }

  it('parks after planning, lease released, goal_awaiting_human fired', async () => {
    const fired: GoalAwaitingHumanPayload[] = [];
    hooks.registerVoid('goal_awaiting_human', async (p) => {
      fired.push(p);
    });
    const parkGoal = vi.spyOn(store, 'parkGoal');
    const goal = make();
    const r = runner(port({ outcome: 'park', tier: 'T1', reason: 'approve the drafted checks' }));

    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.whenIdle();

    expect(attempts).toHaveLength(0);
    // Status and lease change in one write: no window with a lease and no heartbeat.
    expect(parkGoal).toHaveBeenCalledTimes(1);
    expect(parkGoal.mock.calls[0]?.[0]).toBe(goal.id);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      goalId: goal.id,
      kind: 'approve_checks',
      tier: 'T1',
      reason: 'approve the drafted checks',
    });
    const types = store.getEvents(goal.id).map((e) => e.eventType);
    expect(types).toContain('checks_drafted');
    // A parked goal is not an orphan: the stale sweep must leave it alone.
    expect(store.interruptStale(0)).toEqual([]);
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });

  it('resumeAfterApproval starts attempt 1 with baseline captured once', async () => {
    const p = port({ outcome: 'park' });
    const goal = make();
    const r = runner(p);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.whenIdle();

    const [a, b] = await Promise.all([
      r.resumeAfterApproval(goal.id),
      r.resumeAfterApproval(goal.id),
    ]);
    expect([a, b].sort()).toEqual([false, true]);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await r.whenIdle();

    expect(p.captureBaseline).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.sessionKey).toBe(`goal:${goal.id}:attempt-1`);
    // Later calls, and calls for a goal that is not parked, resume nothing.
    expect(await r.resumeAfterApproval(goal.id)).toBe(false);
    expect(await r.resumeAfterApproval('missing')).toBe(false);
    expect(p.captureBaseline).toHaveBeenCalledTimes(1);
  });

  it('small goal skips with checks_drafted{skipped:small}', async () => {
    const goal = make();
    const r = runner(port({ outcome: 'skip', reason: 'small' }));
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');

    const drafted = store.getEvents(goal.id).filter((e) => e.eventType === 'checks_drafted');
    expect(drafted.map((e) => e.payload)).toEqual([{ skipped: 'small' }]);
    expect(attempts).toHaveLength(1);
  });

  it('reject with runUnverified completes unverified', async () => {
    const p = port({ outcome: 'park' });
    const goal = make();
    const r = runner(p);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.whenIdle();

    // What GoalReviewService.rejectDraft({ runUnverified: true }) does after recording the review.
    expect(await r.resumeAfterApproval(goal.id)).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');

    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });

  it('with no verifier, or mode off, the event sequence is unchanged', async () => {
    const shape = (id: string) =>
      store.getEvents(id).map((e) => ({
        type: e.eventType,
        payload: JSON.parse(JSON.stringify(e.payload).split(id).join('ID')),
      }));

    const plain = make();
    const r1 = runner();
    await r1.startGoal(plain.id);
    await waitFor(() => store.get(plain.id)?.status === 'completed', 'plain completed');

    const off = make();
    const r2 = runner(port({ outcome: 'skip' }));
    await r2.startGoal(off.id);
    await waitFor(() => store.get(off.id)?.status === 'completed', 'off completed');

    expect(shape(off.id)).toEqual(shape(plain.id));
    expect(shape(plain.id).map((e) => e.type)).not.toContain('checks_drafted');
  });

  it('renders the approved checks into the attempt prompt, static for the goal', async () => {
    const p = port(
      { outcome: 'park' },
      { approvedCheckDescriptions: (g) => (g.planMd ? ['unit tests pass', 'file exists'] : []) },
    );
    const goal = make();
    const r = runner(p);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.resumeAfterApproval(goal.id);
    await waitFor(() => attempts.length >= 1, 'attempt 1');

    const msg = attempts[0]?.firstMessage ?? '';
    expect(msg).toContain('- unit tests pass');
    expect(msg).toContain('- file exists');
    expect(msg).toContain(
      'Checks are run by the goal runner in a separate sandbox after you call goal_complete; locked test files will be restored.',
    );
    // Appended after the existing prefix (goal text, then plan), never before it.
    expect(msg.startsWith('Goal: Do the thing')).toBe(true);
    expect(msg.indexOf('## Plan')).toBeLessThan(msg.indexOf('- unit tests pass'));
  });

  // Owner decision 2026-12-09: fail_to_pass plus a locked test file is strong (checkStrength, goal-verifier spec.ts).
  it('tells the drafter every way a check is strong', () => {
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('At least one check must be STRONG');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain(
      'a test or command check with `baseline: fail_to_pass` that locks at least one existing test file in lockFiles',
    );
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('strong only if it fails there');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('a test check with a JUnit report');
    // Live g_a93bc9c5e07e406e: no agent knew the report must be written to /out/junit.xml.
    expect(GOAL_DRAFTING_PARAGRAPH).toContain(
      'run command must itself write the report to /out/junit.xml',
    );
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('JEST_JUNIT_OUTPUT_FILE=/out/junit.xml');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('--outputFile.junit=/out/junit.xml');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('a command check with a stdout matcher');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('an http check with expectStatus');
    expect(GOAL_DRAFTING_PARAGRAPH).not.toContain('prefer a JUnit report over bare exit codes');
  });

  it('tells the planner the plan describes the work after approval, never a wait step', () => {
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('the plan describes the work AFTER approval');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('never a step that waits for approval');
  });

  // Live: a planner whose commands were refused ended without proposing checks; the goal had nothing to lock.
  it('tells the planner it MUST propose checks before it ends', () => {
    expect(GOAL_DRAFTING_PARAGRAPH).toContain(
      'You MUST call `goal_propose_checks` before you end this turn',
    );
  });

  // Live: a drafted `stdout contains "# fail 0"` rejected correct code that node 24 reported as
  // `ℹ fail 0`; checks that ran `npm install` passed a lock file CI's `npm ci` rejected. The
  // deterministic lints are goal-verifier drafted-check-lint.ts; this pins the drafter's rules.
  it('tells the drafter to judge a test run by exit code, not reporter text, and to install from the lockfile', () => {
    expect(GOAL_DRAFTING_PARAGRAPH).toContain(
      "Judge a test run by its exit code or its JUnit report, never by the test reporter's summary text",
    );
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('`# fail 0`');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('Match output only for what the goal itself says');
    expect(GOAL_DRAFTING_PARAGRAPH).not.toContain('prefer checks that match output');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('`npm ci` (package-lock.json)');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('`pnpm install --frozen-lockfile` (pnpm-lock.yaml)');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('`yarn install --frozen-lockfile` (yarn.lock)');
  });

  // Live g_5fc84b9377b24b38: `playwright install --with-deps` asked for root in the non-root box and the tests
  // never ran. The deterministic lint is goal-verifier `dropRootOnlySetup`; this pins the drafter's rule.
  it('tells the drafter the sandbox has no root and never to use --with-deps, apt-get or sudo', () => {
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('The check sandbox runs without root');
    expect(GOAL_DRAFTING_PARAGRAPH).toContain(
      "the Playwright image already has the browsers' system dependencies",
    );
    expect(GOAL_DRAFTING_PARAGRAPH).toContain('never use `--with-deps`, `apt-get` or `sudo`');
  });

  it('tells the attempt the checks are approved and to start now, with one Plan heading', async () => {
    const p = port({ outcome: 'park' }, { approvedCheckDescriptions: () => ['unit tests pass'] });
    const goal = make();
    const r = runner(p, {
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: '## Plan\n1. Wait for approval.\n2. Fix it.', turnCount: 1 };
      },
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.resumeAfterApproval(goal.id);
    await waitFor(() => attempts.length >= 1, 'attempt 1');

    const msg = attempts[0]?.firstMessage ?? '';
    expect(msg).toContain(
      'These checks are approved and locked. Approval is done: start the work now, skip any plan step that waits for approval, and call goal_complete when finished.',
    );
    expect(msg.match(/## Plan/g)).toHaveLength(1);
    expect(msg.indexOf('Approval is done')).toBeGreaterThan(msg.indexOf('- unit tests pass'));
  });

  it('auto_approve locks and runs attempt 1 without ever parking or raising a human card', async () => {
    const fired: string[] = [];
    hooks.registerVoid('goal_awaiting_human', async (p) => {
      fired.push(p.goalId);
    });
    const seen: string[] = [];
    const orig = store.updateRunStatus.bind(store);
    vi.spyOn(store, 'updateRunStatus').mockImplementation((id, owner, status, extra) => {
      seen.push(status);
      return orig(id, owner, status, extra);
    });
    const autoLock = vi.fn(async (_g: Goal) => true);
    const p = port({ outcome: 'auto_approve', via: 'creator' }, { autoLock });
    const goal = make();
    const r = runner(p);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');

    expect(autoLock).toHaveBeenCalledTimes(1);
    expect(p.captureBaseline).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveLength(1);
    expect(seen).not.toContain('awaiting_approval');
    expect(fired).toEqual([]);
  });

  it('auto_approve falls back to a human park when the lock is refused or throws', async () => {
    for (const autoLock of [
      async () => false,
      async () => {
        throw new Error('boom');
      },
    ]) {
      const goal = make();
      const r = runner(port({ outcome: 'auto_approve', via: 'auto_t0' }, { autoLock }));
      await r.startGoal(goal.id);
      await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
      await r.whenIdle();
    }
    expect(attempts).toHaveLength(0);
  });

  it('a cancel of a parked goal goes only through rejectAwaitingApproval, and only when parked', async () => {
    const goal = make();
    const r = runner(port({ outcome: 'park' }));
    // Not parked yet (status running): nothing is cancelled.
    expect(await r.rejectAwaitingApproval(goal.id, { runUnverified: false })).toBe(false);
    expect(store.get(goal.id)?.status).toBe('running');

    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.whenIdle();
    expect(await r.rejectAwaitingApproval(goal.id, { runUnverified: false })).toBe(true);
    expect(store.get(goal.id)?.status).toBe('cancelled');
    expect(await r.rejectAwaitingApproval(goal.id, { runUnverified: false })).toBe(false);
    expect(attempts).toHaveLength(0);
  });

  it('rejectAwaitingApproval with runUnverified resumes once', async () => {
    const goal = make();
    const r = runner(port({ outcome: 'park' }));
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'awaiting_approval', 'awaiting_approval');
    await r.whenIdle();
    expect(await r.rejectAwaitingApproval(goal.id, { runUnverified: true })).toBe(true);
    expect(await r.rejectAwaitingApproval(goal.id, { runUnverified: true })).toBe(false);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(attempts).toHaveLength(1);
  });
});

// FINAL-FIX-2 pin at the seam that enforces it: `GoalRunner.rejectAwaitingApproval` (index.ts) hands a deny's decision to
// `cancelWithDecision`, so the cancel and its audit commit together (cited by goal-verifier review-service.ts, "m-A").
describe('GoalRunner.rejectAwaitingApproval with a decision', () => {
  const decision = {
    attemptN: null,
    record: { kind: 'reject_checks', note: 'no', decidedBy: 'u', via: 'web' },
    payload: { kind: 'reject_checks' },
  } as const;

  const parkedGoal = (store: SQLiteGoalStore) => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    store.updateStatus(goal.id, 'awaiting_approval');
    return goal;
  };

  const make = (store: SQLiteGoalStore) =>
    new GoalRunner({
      store,
      judgeCheck: passJudge,
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

  it('cancels the goal and records exactly one reject_checks row and one review_decided event', async () => {
    const store = new ReviewGoalStore(':memory:');
    const goal = parkedGoal(store);
    expect(
      await make(store).rejectAwaitingApproval(goal.id, { runUnverified: false, decision }),
    ).toBe(true);
    expect(store.get(goal.id)?.status).toBe('cancelled');
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
    expect(store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided')).toHaveLength(
      1,
    );
  });

  it('throws and leaves the goal awaiting_approval when the store cannot cancel atomically', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = parkedGoal(store);
    await expect(
      make(store).rejectAwaitingApproval(goal.id, { runUnverified: false, decision }),
    ).rejects.toThrow('cannot record a deny atomically');
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });
});
