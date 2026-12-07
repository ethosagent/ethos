// P6: `git_merge` is composed on the mission loop, a goal's verified commit reaches `verificationOf`,
// and the tool-class lists carry it. Enforcers: `missionTools` (compose-loop-missions.ts),
// `defaultVerificationOf` (mission-verified-sha.ts), `MISSION_GOAL_TOOLS` (mission-act-wiring.ts) and
// the initiative NEVER list (extensions/initiative-runner/src/tool-classes.ts).
import type { GoalVerifierPort } from '@ethosagent/goal-runner';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { INITIATIVE_NEVER_TOOLS } from '@ethosagent/initiative-runner';
import type { BeforeToolCallPayload, Goal, Tool } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { MISSION_GOAL_TOOLS } from '../mission-act-wiring';
import { createGoalHeadOf, defaultVerificationOf, withVerifiedSha } from '../mission-verified-sha';
import { type ActRig, activate, actRig, charterYaml, seedBrief, toolCtx } from './mission-act-rig';

const SHA = 'c'.repeat(40);
const rigs: ActRig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.dispose();
});

describe('defaultVerificationOf', () => {
  const store = new SQLiteGoalStore(':memory:');
  const make = () =>
    store.create({ userId: 'u', personalityId: 'p', origin: 'cli', title: 't', goalText: 'g' });

  it('returns the level and the sha the goal was verified at', async () => {
    const g = make();
    store.updateStatus(g.id, 'completed', { verificationLevel: 'verified', verifiedSha: SHA });
    expect(await defaultVerificationOf(store)({ missionId: 'm', goalId: g.id })).toEqual({
      level: 'verified',
      sha: SHA,
    });
  });

  it('omits the sha when none was recorded, and is null for an unknown or unlevelled goal', async () => {
    const g = make();
    expect(await defaultVerificationOf(store)({ missionId: 'm', goalId: g.id })).toBeNull();
    store.updateStatus(g.id, 'completed', { verificationLevel: 'verified' });
    expect(await defaultVerificationOf(store)({ missionId: 'm', goalId: g.id })).toEqual({
      level: 'verified',
    });
    expect(await defaultVerificationOf(store)({ missionId: 'm', goalId: 'nope' })).toBeNull();
  });
});

describe('the verified sha reaches the goal', () => {
  const goal = { id: 'g1' } as Goal;
  const converged = { decision: 'converged', level: 'verified' } as const;
  const verifier = (result: Record<string, unknown>) =>
    ({
      needsApproval: () => ({ outcome: 'skip' }),
      latestDraftRev: () => 0,
      autoLock: async () => false,
      captureBaseline: async () => {},
      approvedCheckDescriptions: () => [],
      verify: async () => result,
    }) as never as GoalVerifierPort;

  it('createGoalHeadOf reads HEAD in the goal workspace through the mission git exec', async () => {
    const seen: Array<{ args: readonly string[]; key?: string; missionId: string }> = [];
    const exec = async (
      args: readonly string[],
      o: { workspaceKey?: string; missionId: string },
    ) => {
      seen.push({ args, key: o.workspaceKey, missionId: o.missionId });
      return { code: 0, stdout: `${SHA}\n`, stderr: '' };
    };
    const headOf = createGoalHeadOf(exec as never, (id) => (id === 'g1' ? 'm1' : null));
    expect(await headOf({ id: 'g1' })).toBe(SHA);
    expect(seen[0]).toMatchObject({ key: 'goal:g1', missionId: 'm1' });
    expect(await headOf({ id: 'plain' })).toBeNull();
    const bad = createGoalHeadOf(
      (async () => ({ code: 0, stdout: 'HEAD', stderr: '' })) as never,
      () => 'm1',
    );
    expect(await bad({ id: 'g1' })).toBeNull();
    const boom = createGoalHeadOf(
      (async () => {
        throw new Error('x');
      }) as never,
      () => 'm1',
    );
    expect(await boom({ id: 'g1' })).toBeNull();
  });

  it('withVerifiedSha adds the head to a converged verified result only', async () => {
    const headOf = async () => SHA;
    const run = (r: Record<string, unknown>) =>
      withVerifiedSha(verifier(r), headOf).verify({ goal } as never);
    expect(await run(converged)).toMatchObject({ verifiedSha: SHA });
    expect(await run({ ...converged, level: 'verified_host' })).not.toHaveProperty('verifiedSha');
    expect(await run({ decision: 'retry', level: 'verified' })).not.toHaveProperty('verifiedSha');
    const none = withVerifiedSha(verifier(converged), async () => null);
    expect(await none.verify({ goal } as never)).not.toHaveProperty('verifiedSha');
    const throws = withVerifiedSha(verifier(converged), async () => {
      throw new Error('box gone');
    });
    expect(await throws.verify({ goal } as never)).toEqual(converged);
  });
});

describe('git_merge on the mission loop', () => {
  it('is a goal tool and an initiative NEVER tool', () => {
    expect(MISSION_GOAL_TOOLS).toContain('git_merge');
    expect(INITIATIVE_NEVER_TOOLS.has('git_merge')).toBe(true);
  });

  it('is registered, and a level 1 mission is refused above_level by the gate and by the tool', async () => {
    const r = actRig();
    rigs.push(r);
    seedBrief(r.lazy);
    await activate(
      r,
      'm1',
      charterYaml('m1', { think: true, level: 1, grant: '{ spend: { usd_per_day: 10 } }' }),
    );
    await r.rt.tick();
    const [goal] = r.goals.list() as Goal[];
    if (goal === undefined) throw new Error('no goal');
    expect(r.tools.has('git_merge')).toBe(true);
    const sessionKey = `goal:${goal.id}:1`;
    r.sessions.set('sid-1', sessionKey);
    const args = { remote: '/srv/app.git', branch: 'feat/x' };
    const payload: BeforeToolCallPayload = {
      sessionId: 'sid-1',
      toolCallId: 'c1',
      toolName: 'git_merge',
      args,
    };
    expect(await r.hooks.fireModifying('before_tool_call', payload)).toMatchObject({
      error: expect.stringContaining('above_level'),
    });
    const tool = r.tools.get('git_merge') as Tool;
    expect(await tool.execute(args, toolCtx({ sessionKey, sessionId: 'sid-1' }))).toMatchObject({
      ok: false,
      error: expect.stringContaining('above_level'),
    });
    expect(r.rawStore().listActions('m1')).toEqual([]);
  });
});
