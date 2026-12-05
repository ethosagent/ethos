// GoalRunner.judgeAttempt with verifier-first goals (plan 03, Task D3). The verifier is a fake port; the
// real verifier is exercised in extensions/goal-verifier and, end to end, in packages/wiring.
import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type {
  AcceptanceSpec,
  AgentEvent,
  Goal,
  GoalAwaitingHumanPayload,
  LockPayload,
  Verdict,
} from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner, type GoalRunnerConfig } from '../index';
import type { GoalVerifierPort, GoalVerifyInput, GoalVerifyResult } from '../verifier-port';

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const PAYLOAD: LockPayload = {
  v: 1,
  goalId: 'x',
  goalTextSha256: 'h',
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
    rubric: [{ id: 'r1', description: 'readable', weight: 1, evidence: ['diff'] }],
    threshold: 0.8,
  },
  lockedFiles: [],
  baseline: { gitHead: null, manifestSha256: 'm' },
  sandbox: { image: 'img', imagesByDriver: {} },
  judge: { panel: [] },
  tier: 'T0',
};

const converged = (level: 'verified' | 'verified_host' = 'verified'): GoalVerifyResult => ({
  score: 1,
  perCriterion: [{ id: 'c1', pass: true, evidence: 'ok', method: 'sandbox', status: 'pass' }],
  lockSha256: 's',
  flags: [],
  decision: 'converged',
  verification: level,
  level,
});

const retry = (): GoalVerifyResult => ({
  score: 1,
  perCriterion: [
    {
      id: 'c1',
      pass: false,
      evidence: 'exit code 1, expected 0',
      gap: 'build prints ok: exit code 1, expected 0\nTAIL-OF-OUTPUT boom',
      method: 'sandbox',
      status: 'fail',
      evidenceIds: ['ev_stdout1'],
    },
    {
      id: 'r1',
      pass: false,
      evidence: 'j1: yes\nj0: no',
      method: 'panel',
      status: 'contested',
      evidenceIds: ['ev_judge1'],
    },
  ],
  lockSha256: 's',
  flags: [],
  decision: 'retry',
});

const review = (reason: string, flags: string[] = []): GoalVerifyResult => ({
  score: 0,
  perCriterion: [],
  lockSha256: 's',
  flags,
  decision: 'review',
  reviewReason: reason,
});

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

describe('verifier mode and legacy goals', () => {
  let store: SQLiteGoalStore;
  let hooks: DefaultHookRegistry;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    hooks = new DefaultHookRegistry();
  });

  const attempt = (text: string) =>
    async function* (): AsyncGenerator<AgentEvent> {
      yield { type: 'done', text, turnCount: 1 };
    };

  const unusedPort = (): GoalVerifierPort => ({
    needsApproval: () => ({ outcome: 'skip' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    captureBaseline: async () => {},
    verify: async () => {
      throw new Error('verify must not run for a goal with no lock');
    },
  });

  const SPEC: AcceptanceSpec = {
    checks: [{ id: 'k', description: 'it works' }],
    rubric: [],
    threshold: 0.8,
  };

  it('required mode + null criteria parks for review without judging (H1)', async () => {
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: 'ok' });
    const fired: GoalAwaitingHumanPayload[] = [];
    hooks.registerVoid('goal_awaiting_human', async (p) => {
      fired.push(p);
    });
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    const r = new GoalRunner({
      store,
      hooks,
      verifier: unusedPort(),
      verifierMode: 'required',
      judgeCheck,
      runAttempt: attempt('out'),
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    expect(judgeCheck).not.toHaveBeenCalled();
    expect(fired[0]).toMatchObject({ kind: 'review' });
    expect(fired[0]?.reason).toContain('required');
  });

  it('required mode + legacy criteria that converge still park (no lock, no auto-complete)', async () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      acceptanceCriteria: SPEC,
    });
    const r = new GoalRunner({
      store,
      hooks,
      verifier: unusedPort(),
      verifierMode: 'required',
      judgeCheck: async () => ({ pass: true, evidence: 'ok' }),
      runAttempt: attempt('out'),
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
  });

  it('optional mode + no lock completes as before', async () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    const r = new GoalRunner({
      store,
      hooks,
      verifier: unusedPort(),
      verifierMode: 'optional',
      judgeCheck: async () => ({ pass: true, evidence: 'ok' }),
      runAttempt: attempt('out'),
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });

  it('the gate-rejection exhausted transition stamps verification_level (0.1 carry)', async () => {
    hooks.registerClaiming('before_goal_complete', async () => ({
      handled: true,
      reason: 'not yet',
    }));
    const stamp = async (criteria: AcceptanceSpec | null) => {
      const goal = store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'g',
        maxAttempts: 1,
        ...(criteria ? { acceptanceCriteria: criteria } : {}),
      });
      const r = new GoalRunner({
        store,
        hooks,
        judgeCheck: async () => ({ pass: true, evidence: 'ok' }),
        runAttempt: async function* (): AsyncGenerator<AgentEvent> {
          yield {
            type: 'tool_start',
            toolCallId: 't1',
            toolName: 'goal_complete',
            args: { summary: 'finished', output_md: 'out' },
          };
          yield {
            type: 'tool_end',
            toolCallId: 't1',
            toolName: 'goal_complete',
            ok: true,
            durationMs: 1,
          };
          yield { type: 'done', text: 'out', turnCount: 1 };
        },
      });
      await r.startGoal(goal.id);
      await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');
      return store.get(goal.id)?.verificationLevel;
    };
    expect(await stamp(null)).toBe('unverified');
    expect(await stamp(SPEC)).toBe('legacy');
  });

  // P30 on the gate-rejection path (`exhaustedLevel` in index.ts): the same rules as `unlockedLevel`, and a
  // lock never makes an exhausted goal anything but `unverified`.
  describe('exhausted by the completion gate (exhaustedLevel)', () => {
    const exhaust = async (
      mode: 'off' | 'optional',
      opts: { criteria: AcceptanceSpec | null; locked: boolean },
    ) => {
      hooks.registerClaiming('before_goal_complete', async () => ({
        handled: true,
        reason: 'not yet',
      }));
      const goal = store.create({
        userId: 'u',
        personalityId: 'p',
        origin: 'cli',
        title: 't',
        goalText: 'g',
        maxAttempts: 1,
        ...(opts.criteria ? { acceptanceCriteria: opts.criteria } : {}),
      });
      if (opts.locked) {
        store.lockChecks({
          goalId: goal.id,
          payload: { ...PAYLOAD, goalId: goal.id },
          payloadSha256: 's',
          approvedBy: 'me',
          approvedVia: 'cli',
          tier: 'T0',
        });
      }
      const r = new GoalRunner({
        store,
        hooks,
        verifier: unusedPort(),
        verifierMode: mode,
        judgeCheck: async () => ({ pass: true, evidence: 'ok' }),
        runAttempt: async function* (): AsyncGenerator<AgentEvent> {
          yield {
            type: 'tool_start',
            toolCallId: 't1',
            toolName: 'goal_complete',
            args: { summary: 'finished', output_md: 'out' },
          };
          yield {
            type: 'tool_end',
            toolCallId: 't1',
            toolName: 'goal_complete',
            ok: true,
            durationMs: 1,
          };
          yield { type: 'done', text: 'out', turnCount: 1 };
        },
      });
      await r.startGoal(goal.id);
      await waitFor(() => store.get(goal.id)?.status === 'exhausted', 'exhausted');
      return store.get(goal.id)?.verificationLevel;
    };

    it('a skipped goal with legacy criteria is stamped unverified (verifier on, no lock)', async () => {
      expect(await exhaust('optional', { criteria: SPEC, locked: false })).toBe('unverified');
    });

    it('mode off keeps legacy for an unlocked goal with criteria', async () => {
      expect(await exhaust('off', { criteria: SPEC, locked: false })).toBe('legacy');
    });

    it('a locked goal is unverified even under a mode-off finish-only verifier', async () => {
      expect(await exhaust('off', { criteria: SPEC, locked: true })).toBe('unverified');
    });
  });
});

describe('R14 off is inert', () => {
  const norm = (store: SQLiteGoalStore, goal: Goal) =>
    store.getEvents(goal.id).map((e) => ({
      type: e.eventType,
      payload: JSON.parse(JSON.stringify(e.payload).split(goal.id).join('<goal>')) as unknown,
    }));

  async function scenario(withPort: boolean): Promise<{
    events: ReturnType<typeof norm>;
    status: string | undefined;
    level: string | null | undefined;
    verdicts: Array<Verdict | null>;
  }> {
    const store = new SQLiteGoalStore(':memory:');
    const hooks = new DefaultHookRegistry();
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      maxAttempts: 2,
      acceptanceCriteria: {
        checks: [{ id: 'k', description: 'it works' }],
        rubric: [{ id: 'q', description: 'tidy', weight: 1 }],
        threshold: 0.8,
      },
    });
    let n = 0;
    const r = new GoalRunner({
      store,
      hooks,
      ...(withPort
        ? {
            verifier: {
              needsApproval: () => ({ outcome: 'skip' as const }),
              autoLock: async () => false,
              approvedCheckDescriptions: () => [],
              captureBaseline: async () => {},
              verify: async () => {
                throw new Error('verify must not run with no lock');
              },
            },
            verifierMode: 'off' as const,
          }
        : {}),
      judgeCheck: async () => ({ pass: ++n > 2, evidence: 'judged' }),
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN', turnCount: 1 };
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await r.whenIdle();
    return {
      events: norm(store, goal),
      status: store.get(goal.id)?.status,
      level: store.get(goal.id)?.verificationLevel,
      verdicts: store.getAttempts(goal.id).map((a) => a.verdict),
    };
  }

  it('a runner with the verifier port wired but no lock behaves exactly like one with no verifier', async () => {
    const without = await scenario(false);
    const withPort = await scenario(true);
    expect(withPort.events).toEqual(without.events);
    expect(withPort.status).toBe(without.status);
    expect(withPort.level).toBe(without.level);
    expect(withPort.verdicts).toEqual(without.verdicts);
    // And the no-verifier run is the pre-verifier sequence: no verify_* or review_* events.
    const types = without.events.map((e) => e.type);
    expect(types).not.toContain('verify_start');
    expect(types).not.toContain('review_requested');
    expect(types).toContain('complete_rejected');
    expect(types).toContain('done');
  });
});
