// A3: a parked mission goal is settled by the `goal_awaiting_human` hook, not at the next 5-minute tick.
// Enforcers: `registerMissionSettleHook` (compose-loop-missions.ts) and `MissionsRuntime.settleGoal`
// (compose-missions.ts: one try of the write lock, retries at `settleRetryMs`, YOLO re-read under the lock).
import { DefaultHookRegistry } from '@ethosagent/core';
import type { GoalApprovalPort } from '@ethosagent/mission-runner';
import { missionsDbPath, SQLiteMissionStore } from '@ethosagent/mission-store';
import type { GoalAwaitingHumanPayload } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { registerMissionSettleHook } from '../compose-loop-missions';
import { tryAcquireMissionWriteLock } from '../mission-write-lock';
import { build, charter, dataDir, ENABLED, setConstitution } from './compose-missions-fixtures';

const park = (goalId: string, origin = 'mission:m1'): GoalAwaitingHumanPayload => ({
  goalId,
  title: 'Sign-up form',
  origin: origin as GoalAwaitingHumanPayload['origin'],
  personalityId: 'engineer',
  kind: 'approve_checks',
  reason: 'checks drafted',
  tier: 'T1',
});

async function world(retry: readonly number[] = [30, 30]) {
  setConstitution(ENABLED);
  const approved: string[] = [];
  const goalApproval: GoalApprovalPort = {
    approveParked: async (goalId) => {
      approved.push(goalId);
      return { ok: true, tier: 'T1' };
    },
  };
  const rt = build({
    goalApproval,
    settleRetryMs: retry,
    goalStore: {
      create: (i) => ({ id: `goal-${i.title}` }),
      list: () => [],
      get: (id) => (id === 'g1' ? ({ origin: 'mission:m1' } as never) : null),
      getEvents: () => [],
      listReviews: () => [],
      getAttempts: () => [],
      getLock: () => null,
    },
  });
  const saved = await rt.save({
    yaml: charter('m1').replace('mode: standard', 'mode: yolo'),
    actor: { id: 'cli' },
  });
  if (!saved.ok) throw new Error(`save failed: ${saved.code} ${saved.message}`);
  await rt.transition('m1', { state: 'active', expectedCharterSha256: saved.charterSha256 }, 'cli');
  // An item whose goal g1 is running: what the bridge leaves behind (`linkBacklogGoal`).
  const raw = new SQLiteMissionStore(missionsDbPath(dataDir));
  raw.insertBacklogItem({
    id: 'i1',
    missionId: 'm1',
    sourceKind: 'owner',
    title: 'Sign-up form',
    bodyMd: 'Add the form',
    kind: 'code',
    rank: 1,
  } as never);
  raw.setBacklogState('i1', 'in_goal', undefined, 'g1');
  raw.close();
  const decisions = async () =>
    (await rt.open()).view
      .listEvents('m1')
      .filter((e) => e.kind === 'decision' && e.refId === 'g1' && e.actor === 'mission:auto');
  return { rt, approved, decisions };
}

describe('MissionsRuntime.settleGoal (event-driven YOLO settle)', () => {
  it('a park hook locks the checks within the one hook call, no tick', async () => {
    const { rt, approved, decisions } = await world();
    const hooks = new DefaultHookRegistry();
    registerMissionSettleHook(hooks, rt);

    await hooks.fireVoid('goal_awaiting_human', park('g1'));

    expect(approved).toEqual(['g1']);
    const [row] = await decisions();
    expect(JSON.parse(row?.payloadJson ?? '{}')).toMatchObject({
      tool: 'goal_checks',
      via: 'mission_yolo',
    });
  });

  it('ignores a goal that is not a mission goal, and one no backlog item names', async () => {
    const { rt, approved } = await world();
    const hooks = new DefaultHookRegistry();
    registerMissionSettleHook(hooks, rt);
    await hooks.fireVoid('goal_awaiting_human', park('g1', 'cli'));
    expect(approved).toEqual([]);
    expect(await rt.settleGoal('g-unknown')).toBe('settled');
    expect(approved).toEqual([]);
  });

  it('a busy lock is not waited on: it retries, and settles once the lock is free', async () => {
    const { rt, approved } = await world([30, 30]);
    const lock = await tryAcquireMissionWriteLock(dataDir);
    if (!lock.ok) throw new Error('lock not taken');
    expect(await rt.settleGoal('g1')).toBe('busy');
    expect(approved).toEqual([]);
    lock.release();
    await vi.waitFor(() => expect(approved).toEqual(['g1']), { timeout: 2_000, interval: 10 });
  });

  it('after the last retry it leaves the goal to the tick', async () => {
    const { rt, approved } = await world([10, 10]);
    const lock = await tryAcquireMissionWriteLock(dataDir);
    if (!lock.ok) throw new Error('lock not taken');
    try {
      expect(await rt.settleGoal('g1')).toBe('busy');
      await new Promise((r) => setTimeout(r, 150));
      expect(approved).toEqual([]);
    } finally {
      lock.release();
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(approved).toEqual([]);
  });

  it('YOLO off decides nothing: no lock of the checks, no decision', async () => {
    const { rt, approved, decisions } = await world();
    setConstitution('missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: false\n');
    expect(await rt.settleGoal('g1')).toBe('settled');
    expect(approved).toEqual([]);
    expect(await decisions()).toEqual([]);
  });
});
