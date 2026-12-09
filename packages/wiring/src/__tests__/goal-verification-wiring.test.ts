// What `createAgentLoop` hands the goal runner and the hosts, with the verifier-first block in config.
//
// Drives the REAL composition root against a throwaway `~/.ethos` (same setup as
// goal-check-judge-wiring.test.ts). Docker is never contacted: the check sandbox is built lazily
// (goal-verification.ts `LazyDockerSandbox`), and no check runs here.
//
// `Reflect.get(executor, ...)` reads the runner's private `verifier` / `verifierMode` / `runPlan`:
// they are the thing under test (what build-agent-loop passed in), and the runner exposes no getter.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgentLoop, type WiringConfig } from '../index';

const IMG = `img@sha256:${'b'.repeat(64)}`;
let home: string;
let dataDir: string;
const prevEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-goal-verif-wiring-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  for (const key of ['HOME', 'ETHOS_STATE_DIR'] as const) prevEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.ETHOS_STATE_DIR = dataDir;
});
afterAll(() => {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

const base: WiringConfig = { provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'sk-test' };
const open = (over: Partial<WiringConfig> = {}) =>
  createAgentLoop(
    { ...base, ...over },
    { dataDir, workingDir: home, profile: 'web', disableDocker: true },
  );

type PlanRun = (
  sessionKey: string,
  message: string,
  o: { personalityId?: string; origin?: string },
) => AsyncIterable<unknown>;

describe('createAgentLoop composes goal verification', () => {
  it('mode off: build-agent-loop passes no verifier', async () => {
    const result = await open();
    try {
      const { executor, review, verification, dockerAvailable, composed, history } = result.goals;
      expect(Reflect.get(executor, 'verifier')).toBeUndefined();
      expect(Reflect.get(executor, 'verifierMode')).toBe('off');
      expect([review, verification, dockerAvailable, composed]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      // P29: past goals keep their evidence and reopen; `history` is present exactly when nothing is composed.
      expect(history?.verification).toBe(result.goals.store);
      expect(typeof history?.review.reopen).toBe('function');
    } finally {
      await result.dispose();
    }
  });

  it('F2: metrics are composed whatever the mode, and read the goal store', async () => {
    for (const over of [{}, { goals: { verifier: { mode: 'optional' as const, image: IMG } } }]) {
      const result = await open(over);
      try {
        const now = Date.now();
        const m = await result.goals.metrics({ since: now - 60_000, until: now + 60_000 });
        expect(m.completed).toBe(0);
        expect(m.reviewMinutes).toEqual({ count: 0, p50: null, p90: null });
        expect(m.verifySpendUsd).toBe(0);
      } finally {
        await result.dispose();
      }
    }
  });

  it('F2: verify spend is read from the real usage ledger, goal_judge rows of this store only, inside the window', async () => {
    for (const over of [{}, { goals: { verifier: { mode: 'optional' as const, image: IMG } } }]) {
      const result = await open(over);
      try {
        const goal = result.goals.store.create({
          userId: 'u',
          personalityId: 'p',
          origin: 'cli',
          title: 't',
          goalText: 'g',
        });
        const row = (
          kind: 'goal_judge' | 'memory_capture',
          sourceRef: string,
          cost: number,
          ts: string,
        ) =>
          result.usageMeter.recordExternal({
            kind,
            sourceRef,
            provider: 'anthropic',
            model: 'm',
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            estimatedCostUsd: cost,
            outcome: 'ok',
            ts,
          });
        // Both loops of this test share one data dir, so the second starts from the first's spend.
        const t = Date.now();
        const before = (await result.goals.metrics({ since: t - 60_000, until: t + 60_000 }))
          .verifySpendUsd;
        const inside = new Date(Date.now() - 1000).toISOString();
        row('goal_judge', goal.id, 0.25, inside);
        row('goal_judge', goal.id, 0.5, inside);
        row('memory_capture', goal.id, 9, inside);
        row('goal_judge', 'g_not_in_this_store', 7, inside);
        row('goal_judge', goal.id, 11, new Date(Date.now() - 3_600_000).toISOString());
        const now = Date.now();
        const m = await result.goals.metrics({ since: now - 60_000, until: now + 60_000 });
        expect(m.verifySpendUsd - before).toBeCloseTo(0.75);
        const later = await result.goals.metrics({ since: now + 1000, until: now + 2000 });
        expect(later.verifySpendUsd).toBe(0);
      } finally {
        await result.dispose();
      }
    }
  });

  it('mode optional: the runner gets the composed verifier and the hosts get its review service', async () => {
    const result = await open({ goals: { verifier: { mode: 'optional', image: IMG } } });
    try {
      const { executor, review, verification, dockerAvailable, composed, store } = result.goals;
      // The runner holds the composed verifier behind `withVerifiedSha` (mission-verified-sha.ts):
      // a delegating wrapper, so it answers what the composed one answers.
      const held = Reflect.get(executor, 'verifier') as NonNullable<typeof composed>['verifier'];
      expect(held).toBeDefined();
      expect(held.latestDraftRev('no-such-goal')).toBe(
        composed?.verifier.latestDraftRev('no-such-goal'),
      );
      expect(held.approvedCheckDescriptions({ id: 'x' } as never)).toEqual(
        composed?.verifier.approvedCheckDescriptions({ id: 'x' } as never),
      );
      expect(Reflect.get(executor, 'verifierMode')).toBe('optional');
      // ONE review service: the one the hosts see is the one the verifier's autoLock delegates to.
      expect(review).toBe(composed?.review);
      expect(result.goals.history).toBeUndefined();
      expect(verification).toBe(store);
      expect(typeof dockerAvailable).toBe('function');
      // `alreadyPassing` is left undefined on purpose; the surface has no such field.
      expect('alreadyPassing' in result.goals).toBe(false);
    } finally {
      await result.dispose();
    }
  });

  it('mode on with no image does not break createAgentLoop: chat still composes, checks cannot run', async () => {
    // Config degrade: a missing image is a verifier problem, not a reason to refuse every command.
    const result = await open({ goals: { verifier: { mode: 'required' } } });
    try {
      expect(result.goals.composed?.mode).toBe('required');
      expect(await result.goals.dockerAvailable?.()).toBe(false);
      expect(result.loop).toBeDefined();
    } finally {
      await result.dispose();
    }
  });

  it('goal_propose_checks is on the REAL tool registry when the mode is not off, and absent when off', async () => {
    const withTool = async (goals: WiringConfig['goals']) => {
      const result = await open(goals ? { goals } : {});
      try {
        return result.toolRegistry.get('goal_propose_checks') !== undefined;
      } finally {
        await result.dispose();
      }
    };
    expect(await withTool({ verifier: { mode: 'optional', image: IMG } })).toBe(true);
    expect(await withTool({ verifier: { mode: 'required', image: IMG } })).toBe(true);
    expect(await withTool(undefined)).toBe(false);
  });

  it('the planning turn gets goal_propose_checks when the mode is not off, and only then', async () => {
    const planToolset = async (goals: WiringConfig['goals']) => {
      const result = await open(goals ? { goals } : {});
      try {
        const seen: Array<{ toolsetOverride?: string[] }> = [];
        vi.spyOn(result.loop, 'run').mockImplementation(async function* (_m, o) {
          seen.push({ ...(o?.toolsetOverride ? { toolsetOverride: [...o.toolsetOverride] } : {}) });
          yield { type: 'done', text: 'PLAN', turnCount: 1 } as const;
        });
        const runPlan = Reflect.get(result.goals.executor, 'runPlan') as PlanRun;
        const out: unknown[] = [];
        for await (const e of runPlan('goal:g1:plan', 'plan it', { origin: 'cli' })) out.push(e);
        return seen[0]?.toolsetOverride ?? [];
      } finally {
        await result.dispose();
      }
    };
    expect(await planToolset({ verifier: { mode: 'optional', image: IMG } })).toContain(
      'goal_propose_checks',
    );
    expect(await planToolset(undefined)).not.toContain('goal_propose_checks');
  });

  it('M20: finish-only (mode off, a goal awaiting approval) composes review but drafts no checks in a plan turn', async () => {
    const seed = new SQLiteGoalStore(join(dataDir, 'goals.db'));
    const g = seed.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    seed.updateStatus(g.id, 'awaiting_approval');
    seed.close?.();
    const result = await open();
    try {
      expect(result.goals.composed?.finishOnly).toBe(true);
      expect(result.goals.review).toBeDefined();
      const seen: Array<string[] | undefined> = [];
      vi.spyOn(result.loop, 'run').mockImplementation(async function* (_m, o) {
        seen.push(o?.toolsetOverride ? [...o.toolsetOverride] : undefined);
        yield { type: 'done', text: 'PLAN', turnCount: 1 } as const;
      });
      const runPlan = Reflect.get(result.goals.executor, 'runPlan') as PlanRun;
      for await (const _ of runPlan('goal:g1:plan', 'plan it', { origin: 'cli' })) void _;
      expect(seen[0] ?? []).not.toContain('goal_propose_checks');
    } finally {
      await result.dispose();
    }
  });

  it('config is read once: the mode the runner holds is the mode the verifier was composed with', async () => {
    const result = await open({ goals: { verifier: { mode: 'required', image: IMG } } });
    try {
      expect(Reflect.get(result.goals.executor, 'verifierMode')).toBe(result.goals.composed?.mode);
    } finally {
      await result.dispose();
    }
  });
});
