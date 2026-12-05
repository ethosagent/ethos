// GoalRunner.judgeAttempt with verifier-first goals (plan 03, Task D3). The verifier is a fake port; the
// real verifier is exercised in extensions/goal-verifier and, end to end, in packages/wiring.
import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AgentEvent, Goal, GoalAwaitingHumanPayload } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner, type GoalRunnerConfig } from '../index';
import type { GoalVerifierPort, GoalVerifyInput, GoalVerifyResult } from '../verifier-port';
import { converged, PAYLOAD, retry, review, waitFor } from './runner-verify-fixtures';

describe('GoalRunner.judgeAttempt with a locked goal', () => {
  let store: SQLiteGoalStore;
  let hooks: DefaultHookRegistry;
  let attempts: Array<{ sessionKey: string; firstMessage: string }>;
  let verifyCalls: GoalVerifyInput[];
  let verifyImpl: (i: GoalVerifyInput) => Promise<GoalVerifyResult>;

  const port = (): GoalVerifierPort => ({
    needsApproval: () => ({ outcome: 'skip' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async (i) => {
      verifyCalls.push(i);
      return verifyImpl(i);
    },
  });

  const runner = (extra: Partial<GoalRunnerConfig> = {}) =>
    new GoalRunner({
      store,
      hooks,
      verifier: port(),
      verifierMode: 'optional',
      judgeCheck: async () => {
        throw new Error('the legacy judge must not run for a locked goal');
      },
      runAttempt: async function* (sessionKey, firstMessage): AsyncGenerator<AgentEvent> {
        attempts.push({ sessionKey, firstMessage });
        yield { type: 'done', text: `out ${attempts.length}`, turnCount: 1 };
      },
      ...extra,
    });

  const lockedGoal = (maxAttempts = 3): Goal => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'Ship it',
      goalText: 'Do the thing',
      maxAttempts,
    });
    store.lockChecks({
      goalId: goal.id,
      payload: { ...PAYLOAD, goalId: goal.id },
      payloadSha256: 's',
      approvedBy: 'me',
      approvedVia: 'cli',
      tier: 'T0',
    });
    return goal;
  };

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    hooks = new DefaultHookRegistry();
    attempts = [];
    verifyCalls = [];
    verifyImpl = async () => converged();
  });

  const types = (id: string) => store.getEvents(id).map((e) => e.eventType);

  it('converged sets completed + verified when sandboxed', async () => {
    const goal = lockedGoal();
    const done: string[] = [];
    hooks.registerVoid('goal_completed', async (p) => {
      done.push(p.goalId);
    });
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    const g = store.get(goal.id);
    expect(g?.verificationLevel).toBe('verified');
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]).toMatchObject({ attemptN: 1, output: 'out 1' });
    expect(types(goal.id)).toEqual(expect.arrayContaining(['verify_start', 'verify_done', 'done']));
    const attempt = store.getAttempts(goal.id)[0];
    expect(attempt?.verdict?.lockSha256).toBe('s');
    expect(done).toEqual([goal.id]);
  });

  it('converged under local posture is verified_host', async () => {
    verifyImpl = async () => converged('verified_host');
    const goal = lockedGoal();
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(store.get(goal.id)?.verificationLevel).toBe('verified_host');
  });

  it('retry carries failing evidence into the next attempt first message', async () => {
    let n = 0;
    verifyImpl = async () => (++n === 1 ? retry() : converged());
    const goal = lockedGoal();
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(attempts).toHaveLength(2);
    const first = attempts[1]?.firstMessage ?? '';
    expect(first).toContain('## Failing checks');
    expect(first).toContain('build prints ok');
    expect(first).toContain('TAIL-OF-OUTPUT boom');
    expect(first).toContain('ev_stdout1');
    expect(first).toContain('Judges disagree on: r1');
    // The locked criteria are listed, not the legacy empty spec.
    expect(first).toContain('[CHECK] build prints ok');
    expect(first).toContain('[RUBRIC w=1] readable');
    // The failing check appears once (under Failing checks), not again in the gap report.
    expect(first.split('TAIL-OF-OUTPUT boom')).toHaveLength(2);
    expect(types(goal.id)).toContain('complete_rejected');
  });

  it('a verifier verdict never reads as a plateau: flat scores retry until maxAttempts', async () => {
    let n = 0;
    verifyImpl = async () => (++n < 4 ? retry() : converged());
    const goal = lockedGoal(4);
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(attempts).toHaveLength(4);
  });

  it('R2 violation parks for review and never completes', async () => {
    verifyImpl = async () =>
      review('lock_violation: payload hash does not match', ['lock_violation']);
    const fired: GoalAwaitingHumanPayload[] = [];
    hooks.registerVoid('goal_awaiting_human', async (p) => {
      fired.push(p);
    });
    const completed = vi.fn();
    hooks.registerVoid('goal_completed', async () => completed());
    const goal = lockedGoal();
    const r = runner();
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    await r.whenIdle();
    expect(store.get(goal.id)?.verificationLevel ?? null).toBeNull();
    expect(attempts).toHaveLength(1);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ goalId: goal.id, kind: 'review' });
    expect(fired[0]?.reason).toContain('lock_violation');
    expect(types(goal.id)).toEqual(expect.arrayContaining(['verify_done', 'review_requested']));
    expect(completed).not.toHaveBeenCalled();
  });

  it.each([
    ['R11 contested parks', 'contested rubric item r1'],
    ['unverifiable check parks', 'unverifiable check c1'],
  ])('%s', async (_name, reason) => {
    verifyImpl = async () => review(reason);
    const goal = lockedGoal();
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    const requested = store.getEvents(goal.id).find((e) => e.eventType === 'review_requested');
    expect(requested?.payload).toMatchObject({ reason, attemptN: 1 });
  });

  it('a retry on the last attempt exhausts, stamped unverified', async () => {
    verifyImpl = async () => retry();
    const exhausted = vi.fn();
    hooks.registerVoid('goal_exhausted', async () => exhausted());
    const goal = lockedGoal(1);
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');
    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
    await waitFor(() => exhausted.mock.calls.length === 1, 'exhausted hook');
  });

  it('a verifier that throws parks the goal for review (fail closed)', async () => {
    verifyImpl = async () => {
      throw new Error('docker went away');
    };
    const goal = lockedGoal();
    await runner().startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    const err = store.getEvents(goal.id).find((e) => e.eventType === 'error');
    expect(err?.payload).toMatchObject({ code: 'verify_failed' });
    expect(String(err?.payload.error)).toContain('docker went away');
  });

  it('lease lost mid-verify writes nothing', async () => {
    const completed = vi.fn();
    hooks.registerVoid('goal_completed', async () => completed());
    const goal = lockedGoal();
    const r = runner();
    verifyImpl = async () => {
      // A cancel (any process) lands while the checks run.
      r.cancel(goal.id);
      return converged();
    };
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'cancelled', 'cancelled');
    await r.whenIdle();
    expect(store.get(goal.id)?.status).toBe('cancelled');
    expect(store.get(goal.id)?.verificationLevel ?? null).toBeNull();
    expect(types(goal.id)).not.toContain('verify_done');
    expect(types(goal.id)).not.toContain('done');
    expect(store.getAttempts(goal.id)[0]?.verdict ?? null).toBeNull();
    expect(completed).not.toHaveBeenCalled();
  });

  it('R20 a lost lease before verify runs nothing: no verify, no verify_start', async () => {
    const goal = lockedGoal();
    const orig = store.updateRunStatus.bind(store);
    vi.spyOn(store, 'updateRunStatus').mockImplementation((id, owner, status, extra) =>
      status === 'judging' ? false : orig(id, owner, status, extra),
    );
    const r = runner();
    await r.startGoal(goal.id);
    await waitFor(() => attempts.length === 1, 'attempt ran');
    await r.whenIdle();
    expect(verifyCalls).toHaveLength(0);
    expect(types(goal.id)).not.toContain('verify_start');
    expect(types(goal.id)).not.toContain('verify_done');
  });

  it('a locked goal with no baseline yet re-captures it before attempt 1 (resume after a failed capture)', async () => {
    const goal = lockedGoal();
    const captured: string[] = [];
    const r = runner({
      verifier: {
        ...port(),
        captureBaseline: async (g) => {
          captured.push(g.id);
        },
      },
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(captured).toEqual([goal.id]);
  });

  it('N16 with no planning callback a locked goal still re-captures before attempt 1, and a failed capture ends it', async () => {
    const goal = lockedGoal();
    const order: string[] = [];
    const r = runner({
      verifier: {
        ...port(),
        captureBaseline: async () => {
          order.push('capture');
        },
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        order.push('attempt');
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(order[0]).toBe('capture');
    expect(order).toContain('attempt');

    const g2 = lockedGoal();
    const attemptsBefore = attempts.length;
    const r2 = runner({
      verifier: {
        ...port(),
        captureBaseline: async () => {
          throw new Error('disk full');
        },
      },
    });
    await r2.startGoal(g2.id);
    await waitFor(() => store.get(g2.id)?.status === 'failed', 'failed');
    expect(attempts.length).toBe(attemptsBefore);
  });

  it('a failed re-capture ends the goal instead of verifying without a baseline', async () => {
    const goal = lockedGoal();
    const r = runner({
      verifier: {
        ...port(),
        captureBaseline: async () => {
          throw new Error('disk full');
        },
      },
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'failed', 'failed');
    expect(attempts).toHaveLength(0);
    expect(verifyCalls).toHaveLength(0);
  });

  it('a verifier that throws because the run was cancelled writes nothing', async () => {
    const goal = lockedGoal();
    const r = runner();
    verifyImpl = async (i) => {
      r.cancel(goal.id);
      expect(i.signal.aborted).toBe(true);
      throw new Error('verify_aborted');
    };
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'cancelled', 'cancelled');
    await r.whenIdle();
    expect(types(goal.id)).not.toContain('error');
    expect(types(goal.id)).not.toContain('review_requested');
  });
});
