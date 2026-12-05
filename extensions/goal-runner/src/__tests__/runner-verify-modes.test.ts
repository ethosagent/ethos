import { DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type {
  AcceptanceSpec,
  AgentEvent,
  Goal,
  GoalAwaitingHumanPayload,
  Verdict,
} from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner } from '../index';
import type { GoalVerifierPort } from '../verifier-port';
import { PAYLOAD, waitFor } from './runner-verify-fixtures';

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
    latestDraftRev: () => 0,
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
              latestDraftRev: () => 0,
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
