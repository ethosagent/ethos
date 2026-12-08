// Task 2.5 review fixes F2, F3, F4, F7 on the composed rig (mission-act-rig.ts).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { GoalRunner } from '@ethosagent/goal-runner';
import type { AgentEvent, Goal } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ActRig,
  type ActRigOptions,
  activate,
  actRig,
  charterYaml,
  seedBrief,
  toolCtx,
} from './mission-act-rig';

const rigs: ActRig[] = [];
const rig = (o?: ActRigOptions): ActRig => {
  const r = actRig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.dispose();
});

const day = () => new Date().toISOString().slice(0, 10);

async function tickedGoal(r: ActRig): Promise<Goal> {
  seedBrief(r.lazy);
  await activate(r, 'm1', charterYaml('m1', { think: true }));
  const tick = await r.rt.tick();
  expect(tick.result?.missions[0]?.outcome).toBe('acted');
  const [goal] = r.goals.list();
  if (goal === undefined) throw new Error('the tick created no goal');
  return goal;
}

describe('F3: a mission goal is started, not just created', () => {
  it('the tick starts the goal it created, once, through the late-bound startGoal', async () => {
    const r = rig();
    const goal = await tickedGoal(r);
    expect(r.started).toEqual([goal.id]);
  });

  it('with a real GoalRunner the goal runs, ends, settles its item and its budget hold', async () => {
    let runner: GoalRunner | undefined;
    const real = rig({
      startGoal: async (id) => {
        await runner?.startGoal(id);
      },
    });
    runner = new GoalRunner({
      store: real.goals,
      onGoalEnded: real.binding.onGoalEnded,
      runAttempt: real.binding.wrapAttempt(async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'finished', turnCount: 1 };
      }),
    });
    const goal = await tickedGoal(real);
    await runner.whenIdle();
    const view = real.rawStore();
    const item = view.findBacklogByGoalId(goal.id);
    expect(['done', 'failed']).toContain(item?.state);
    const holds = view.listReservations('m1');
    expect(holds).toHaveLength(1);
    expect(holds[0]?.state).toBe('spent');
  });
});

describe('F2: a mission goal is budgeted in production wiring', () => {
  it('the tick holds the goal estimate, so the day budget sees it', async () => {
    const r = rig();
    await tickedGoal(r);
    const view = r.rawStore();
    // The rig's charter grants $10 a day and no `usd_per_goal`, so the hold is the $3 default.
    expect(view.spentToday(day(), 'm1').heldUsd).toBe(3);
  });

  it('with no constitution maxUsdPerDay nothing is adopted into a goal (no_global_ceiling)', async () => {
    const r = rig({ constitution: 'missions:\n  enabled: true\n  maxLevel: 4\n' });
    seedBrief(r.lazy);
    await activate(r, 'm1', charterYaml('m1', { think: true }));
    await r.rt.tick();
    expect(r.goals.list()).toHaveLength(0);
    expect(r.started).toEqual([]);
  });
});

describe('F4: missionOfGoalKey never opens the ledger for a plain goal', () => {
  it('missions disabled and a plain goal ACP job: no missions.db is created', async () => {
    const r = rig({ constitution: 'missions:\n  enabled: false\n' });
    const plain = r.goals.create({
      userId: 'u',
      personalityId: 'engineer',
      origin: 'web',
      title: 't',
      goalText: 'x',
    });
    const job = { id: 'j1', parentSessionKey: `goal:${plain.id}:attempt-1`, label: 'x' } as never;
    expect(r.binding.acp.resolve(job)).toBeNull();
    expect(existsSync(join(r.dataDir, 'missions.db'))).toBe(false);
  });

  it('a goal whose origin names another mission than its item resolves to none', async () => {
    const r = rig();
    const goal = await tickedGoal(r);
    const forged = r.goals.create({
      userId: 'u',
      personalityId: 'engineer',
      origin: 'mission:other',
      title: 't',
      goalText: 'x',
    });
    expect(r.rt.act.missionOfGoalKey(`goal:${forged.id}:attempt-1`)).toBeNull();
    expect(r.rt.act.missionOfGoalKey(`goal:${goal.id}:attempt-1`)).toEqual({
      missionId: 'm1',
      goalId: goal.id,
    });
  });
});

describe('F7: mission_define and mission_status refuse in a shared room, and status is per personality', () => {
  const define = (r: ActRig, ctx = {}) =>
    r.tools
      .get('mission_define')
      ?.execute({ charter_yaml: charterYaml('d0', { level: 0, grant: '{}' }) }, toolCtx(ctx));

  it('a draft from a private chat saves; the same call in a shared room is refused', async () => {
    const r = rig();
    expect(await define(r, { roomAudience: 'private' })).toMatchObject({ ok: true });
    const shared = await define(r, { roomAudience: 'shared' });
    expect(shared).toMatchObject({ ok: false, code: 'not_available' });
  });

  it('mission_status answers the owning personality, never another one, never in a shared room', async () => {
    const r = rig();
    await activate(r, 'm1', charterYaml('m1'));
    const status = (ctx = {}) =>
      r.tools.get('mission_status')?.execute({ mission_id: 'm1' }, toolCtx(ctx));
    expect(await status({ roomAudience: 'private' })).toMatchObject({ ok: true });
    // Fable probe E: another personality used to read this mission's status.
    expect(await status({ personalityId: 'other' })).toMatchObject({
      ok: false,
      code: 'not_available',
    });
    expect(await status({ roomAudience: 'shared' })).toMatchObject({ ok: false });
  });
});

describe('the gate keeps a bounded session-key cache', () => {
  const gate = (r: ActRig, sessionId: string) =>
    r.rt.act.gate({ sessionId, toolCallId: 'c', toolName: 'read_file', args: {} });

  it('a hot session is looked up once; the cache holds at most a few hundred sessions', async () => {
    const r = rig();
    r.sessions.set('hot', 'web:chat');
    await gate(r, 'hot');
    await gate(r, 'hot');
    expect(r.lookups.filter((id) => id === 'hot')).toHaveLength(1);
    for (let i = 0; i < 3_000; i++) {
      r.sessions.set(`s${i}`, `web:chat${i}`);
      await gate(r, `s${i}`);
    }
    r.lookups.length = 0;
    await gate(r, 'hot'); // evicted long ago: fetched again, not served from an unbounded map
    expect(r.lookups).toEqual(['hot']);
  });
});

describe('a native mission goal runs in a seeded /workspace/repo, or not at all', () => {
  /** A box whose `git init` answers `initCode`, `git config` (the identity) and the initial `git commit` 0; the `test -d` probe answers 1. */
  function box(initCode: number) {
    const cmds: Array<{ key: string; cmd: string }> = [];
    const manager = {
      capabilities: { stdin: true },
      exec: async (key: string, cmd: string) => {
        cmds.push({ key, cmd });
        const code = cmd.includes("'git' 'init'")
          ? initCode
          : cmd.includes('git add -A') // the folder base script: nothing staged, the README commit follows
            ? 9
            : cmd.includes('"$GIT_DIR"; then echo') || // the mounted probe: exit 0, no output = not mounted
                cmd.includes("'config'") ||
                cmd.includes("'commit'") ||
                cmd.includes("'add'") ||
                cmd.includes("'checkout'") || // the goal branch `mission/<goalId>`
                cmd.includes('README.md')
              ? 0
              : 1;
        return {
          chunks: (async function* () {
            yield { stream: 'exit', code };
          })(),
        };
      },
    };
    return { cmds, sandbox: { managerFor: () => manager as never } };
  }

  async function runGoal(initCode: number) {
    const b = box(initCode);
    let nativeRan = 0;
    let runner: GoalRunner | undefined;
    const r = rig({
      sandbox: b.sandbox,
      startGoal: async (id) => {
        await runner?.startGoal(id);
      },
    });
    runner = new GoalRunner({
      store: r.goals,
      onGoalEnded: r.binding.onGoalEnded,
      runAttempt: r.binding.wrapAttempt(async function* (): AsyncGenerator<AgentEvent> {
        nativeRan++;
        yield { type: 'done', text: 'finished', turnCount: 1 };
      }),
    });
    const goal = await tickedGoal(r);
    await runner.whenIdle();
    return { b, goal, nativeRan, item: r.rawStore().findBacklogByGoalId(goal.id) };
  }

  it('git-inits the goal box first, then runs the turn', async () => {
    const { b, goal, nativeRan } = await runGoal(0);
    // The runner may retry an unverified attempt: each one probes the box first.
    expect(nativeRan).toBeGreaterThan(0);
    expect(b.cmds.length).toBeGreaterThanOrEqual(2);
    expect(new Set(b.cmds.map((c) => c.key))).toEqual(new Set([`goal:${goal.id}`]));
    expect(
      b.cmds.some((c) => c.cmd.includes("'git' 'init' '-q' '-b' 'main' '/workspace/repo'")),
    ).toBe(true);
    expect(b.cmds.some((c) => c.cmd.includes('README.md'))).toBe(true);
    expect(b.cmds.some((c) => c.cmd.includes("'commit' '-q' '-m'"))).toBe(true);
  });

  it('a seed failure is mission_seed_failed: the turn never runs (fail closed)', async () => {
    const { nativeRan, item } = await runGoal(1);
    expect(nativeRan).toBe(0);
    expect(item?.state).toBe('failed');
  });
});
