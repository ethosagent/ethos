// P6: `git_merge` is composed on the mission loop, a goal's verified commit reaches `verificationOf`,
// and the tool-class lists carry it. Enforcers: `missionTools` (compose-loop-missions.ts),
// `defaultVerificationOf` (mission-verified-sha.ts), `MISSION_GOAL_TOOLS` (mission-act-wiring.ts) and
// the initiative NEVER list (extensions/initiative-runner/src/tool-classes.ts).
import type { GoalVerifierPort } from '@ethosagent/goal-runner';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { INITIATIVE_NEVER_TOOLS } from '@ethosagent/initiative-runner';
import type { BeforeToolCallPayload, Goal, MissionAction, Tool } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { MISSION_GOAL_TOOLS } from '../mission-act-wiring';
import {
  createMissionWorkspaces,
  defaultVerificationOf,
  withMissionWorkspace,
} from '../mission-verified-sha';
import type { MaterializeResult } from '../mission-verify-workspace';
import { type ActRig, activate, actRig, charterYaml, seedBrief, toolCtx } from './mission-act-rig';

const SHA = 'c'.repeat(40);
const rigs: ActRig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.dispose();
});

describe('defaultVerificationOf (the merge gate is keyed by commit, G-MSN-VERIFY)', () => {
  const store = new SQLiteGoalStore(':memory:');
  const make = (origin: string) =>
    store.create({ userId: 'u', personalityId: 'p', origin, title: 't', goalText: 'g' });
  const done = (id: string, level: 'verified' | 'verified_host', sha?: string) =>
    store.updateStatus(id, 'completed', {
      verificationLevel: level,
      ...(sha === undefined ? {} : { verifiedSha: sha }),
    });
  const gate = defaultVerificationOf(store);

  it('is verified at a sha when ANOTHER completed goal of the same mission was verified there', async () => {
    const worker = make('mission:m');
    const merger = make('mission:m');
    done(worker.id, 'verified', SHA);
    expect(await gate({ missionId: 'm', goalId: merger.id, sha: SHA })).toEqual({
      level: 'verified',
      sha: SHA,
    });
  });

  it('is null for a sha whose git_merge was undone (L3), and still verified for another sha', async () => {
    type Row = Pick<MissionAction, 'actionClass' | 'state' | 'undoRecipeJson'>;
    const actions: Row[] = [];
    const worker = make('mission:mu');
    const other = make('mission:mu');
    const merger = make('mission:mu');
    done(worker.id, 'verified', SHA);
    done(other.id, 'verified', 'd'.repeat(40));
    const undoneGate = defaultVerificationOf(store, (id) => (id === 'mu' ? actions : []));
    const recipe = (to: string) => JSON.stringify({ remote: '/r', branch: 'main', from: 'e', to });
    const ask = (sha: string) => undoneGate({ missionId: 'mu', goalId: merger.id, sha });
    expect(await ask(SHA)).toEqual({ level: 'verified', sha: SHA });
    actions.push({ actionClass: 'git_merge', state: 'done', undoRecipeJson: recipe(SHA) });
    expect(await ask(SHA)).toEqual({ level: 'verified', sha: SHA }); // merged, not undone
    actions[0] = { actionClass: 'git_merge', state: 'undone', undoRecipeJson: recipe(SHA) };
    expect(await ask(SHA)).toBeNull();
    expect(await ask('d'.repeat(40))).toEqual({ level: 'verified', sha: 'd'.repeat(40) });
    actions[0] = { actionClass: 'git_merge', state: 'undone', undoRecipeJson: 'not json' };
    expect(await ask(SHA)).toEqual({ level: 'verified', sha: SHA }); // an unreadable row names no sha
  });

  it('is null for another mission, verified_host, another sha, no sha, and a foreign caller', async () => {
    const mine = make('mission:m2');
    const other = make('mission:other');
    const host = make('mission:m2');
    const plain = make('cli');
    done(other.id, 'verified', SHA);
    done(host.id, 'verified_host', SHA);
    expect(await gate({ missionId: 'm2', goalId: mine.id, sha: SHA })).toBeNull();
    const ok = make('mission:m2');
    done(ok.id, 'verified', SHA);
    expect(await gate({ missionId: 'm2', goalId: mine.id, sha: 'd'.repeat(40) })).toBeNull();
    expect(await gate({ missionId: 'm2', goalId: mine.id })).toBeNull();
    expect(await gate({ missionId: 'm2', goalId: 'nope', sha: SHA })).toBeNull();
    expect(await gate({ missionId: 'm2', goalId: plain.id, sha: SHA })).toBeNull();
    expect(await gate({ missionId: 'm2', goalId: mine.id, sha: SHA })).toMatchObject({
      level: 'verified',
    });
  });
});

describe('withMissionWorkspace stamps the materialized commit', () => {
  const goal = { id: 'g1', personalityId: 'p' } as Goal;
  const converged = { decision: 'converged', level: 'verified' } as const;
  const verifier = (result: Record<string, unknown>, seen: string[] = []) =>
    ({
      needsApproval: () => ({ outcome: 'skip' }),
      latestDraftRev: () => 0,
      autoLock: async () => {
        seen.push('autoLock');
        return true;
      },
      captureBaseline: async () => {
        seen.push('captureBaseline');
      },
      approvedCheckDescriptions: () => [],
      verify: async () => {
        seen.push('verify');
        return result;
      },
    }) as never as GoalVerifierPort;
  const port = (result: MaterializeResult | null, calls: string[] = []) =>
    createMissionWorkspaces({
      materialize: async (g) => {
        calls.push(g.id);
        return result;
      },
      contained: () => true,
    });
  const ok: MaterializeResult = { ok: true, sha: SHA, dir: '/v/g1' };

  it('stamps exactly the materialized sha on a converged verified result, nothing else', async () => {
    const run = (r: Record<string, unknown>, m: MaterializeResult | null = ok) =>
      withMissionWorkspace(verifier(r), port(m)).verify({ goal } as never);
    expect(await run(converged)).toMatchObject({ verifiedSha: SHA });
    expect(await run({ ...converged, level: 'verified_host' })).not.toHaveProperty('verifiedSha');
    expect(await run({ decision: 'retry', level: 'verified' })).not.toHaveProperty('verifiedSha');
    // Not a mission goal, or a mission with no box: the inner result as is, no stamp.
    expect(await run(converged, null)).toEqual(converged);
    expect(await run(converged, { ok: false, code: 'no_box' })).toEqual(converged);
  });

  it('a dirty tree or detached HEAD is a retry with no sha and the check run is skipped', async () => {
    const seen: string[] = [];
    for (const code of ['dirty_tree', 'detached_head']) {
      const w = withMissionWorkspace(verifier(converged, seen), port({ ok: false, code }));
      const r = await w.verify({ goal } as never);
      expect(r).toMatchObject({ decision: 'retry', flags: ['workspace_not_committed'] });
      expect(r).not.toHaveProperty('verifiedSha');
      expect(r).not.toHaveProperty('level');
    }
    expect(seen).toEqual([]);
  });

  it('a dirty tree or detached HEAD returns a failing criterion that says what to do', async () => {
    const want: Record<string, RegExp> = {
      dirty_tree: /git add -A && git commit/,
      detached_head: /check out the branch the work started on, then commit/,
    };
    for (const [code, gap] of Object.entries(want)) {
      const w = withMissionWorkspace(verifier(converged), port({ ok: false, code }));
      const r = await w.verify({ goal } as never);
      expect(r.perCriterion).toHaveLength(1);
      const c = r.perCriterion[0];
      expect(c).toMatchObject({ id: 'workspace_committed', pass: false, status: 'fail' });
      expect(c?.evidence).toBe(code);
      expect(c?.gap).toMatch(gap);
      expect(c?.gap).toContain('verification checks only the committed HEAD');
    }
  });

  it('any other materialize failure throws (fail closed) for verify, autoLock and captureBaseline', async () => {
    const seen: string[] = [];
    const w = withMissionWorkspace(
      verifier(converged, seen),
      port({ ok: false, code: 'bundle_mismatch' }),
    );
    await expect(w.verify({ goal } as never)).rejects.toThrow('bundle_mismatch');
    await expect(w.autoLock(goal)).rejects.toThrow('bundle_mismatch');
    await expect(w.captureBaseline(goal)).rejects.toThrow('bundle_mismatch');
    expect(seen).toEqual([]);
  });

  it('sandboxed() is true only for a materialized AND contained goal', async () => {
    const make = (contained: boolean) =>
      createMissionWorkspaces({ materialize: async () => ok, contained: () => contained });
    for (const contained of [true, false]) {
      const ws = make(contained);
      expect(ws.sandboxed(goal)).toBe(false); // nothing materialized yet
      const { token } = await ws.prepare(goal);
      expect(ws.sandboxed(goal)).toBe(contained);
      ws.release(goal.id, token);
      expect(ws.sandboxed(goal)).toBe(false);
    }
  });

  it('two concurrent holders of one goal: the first release does not clear the second', async () => {
    let n = 0;
    const ws = createMissionWorkspaces({
      materialize: async () => ({ ok: true, sha: SHA, dir: `/v/g1-${++n}` }),
      contained: () => true,
    });
    const first = await ws.prepare(goal);
    const second = await ws.prepare(goal);
    expect(first.token).not.toBe(second.token);
    ws.release(goal.id, first.token); // a stale token: the second holder's entry stays
    expect(ws.materialized(goal)).toBe(true);
    expect(ws.workdirOf(goal, '/host')).toBe('/v/g1-2');
    ws.release(goal.id, second.token);
    expect(ws.materialized(goal)).toBe(false);
    expect(ws.workdirOf(goal, '/host')).toBe('/host');
  });

  it('materializes before autoLock and captureBaseline, and the dir is live only during the call', async () => {
    const calls: string[] = [];
    const ws = port(ok, calls);
    const seenDuring: Array<[string, boolean]> = [];
    const inner = verifier(converged);
    const spy: GoalVerifierPort = {
      ...inner,
      autoLock: async () => {
        seenDuring.push(['autoLock', ws.materialized(goal)]);
        return true;
      },
      verify: async (i) => {
        seenDuring.push(['verify', ws.materialized(goal)]);
        return inner.verify(i);
      },
    };
    const w = withMissionWorkspace(spy, ws);
    await w.autoLock(goal);
    await w.verify({ goal } as never);
    expect(seenDuring).toEqual([
      ['autoLock', true],
      ['verify', true],
    ]);
    expect(calls).toEqual(['g1', 'g1']);
    expect(ws.materialized(goal)).toBe(false);
    expect(ws.workdirOf(goal, '/host')).toBe('/host');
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
