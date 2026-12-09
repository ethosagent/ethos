// Live 2026-12-09 (mission auth-flow-local, item cifix-69b15b158a7c-2): the strong-now re-queue
// (`releaseRedraftParks`) moved the parked item back to `adopted` but kept its link to the cancelled goal
// g_80449f9b3487441b. The bridge then created a NEW goal (`:retry5`), whose link was refused because the item was
// still linked (`linkBacklogGoal`), so that goal ran unlinked and failed ("no mission resolves"). The item sat
// `in_goal` on the dead goal, `healEndedGoals` ended that goal AGAIN five minutes later, the repeat end counted as
// another redraft ("could not be locked 4 times") and charged the hold the new start had taken ($5 of $5).
// Enforcers: `settleParkedItem` `clearGoal` (backlog-moves.ts), `releaseRedraftParks` (act/redraft.ts),
// `redraftEnds` (distinct goals), `createOnGoalEnded` (a repeat end charges no hold), `ActBridge.#startGoals`
// (`goal_link_refused`), `retryFailedItem` (an owner may retry a redraft stop).

import { afterEach, describe, expect, it } from 'vitest';
import { createOnGoalEnded } from '../act/goal-ended';
import { REDRAFT_CAP, redraftEnds } from '../act/redraft';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

/** A YOLO-shaped host whose goal store knows each goal's status, with the production reconcile wired. */
function rig() {
  const goals = goalPort();
  const status = new Map<string, string>();
  const strong = new Set<string>();
  let onEnded: ReturnType<typeof createOnGoalEnded> | undefined;
  const h = hostSetup({
    briefs: briefPort([]).port,
    goals: goals.port,
    level: 2,
    over: {
      draftStrongNow: (goalId) => strong.has(goalId),
      goalWorkOf: (goalId) => {
        const s = status.get(goalId);
        return s === undefined
          ? null
          : { status: s, origin: 'mission:m1', costUsd: null, completedAt: 0 };
      },
      onGoalEnded: (g, s, level) => onEnded?.(g, s, level),
    },
  });
  hosts.push(h);
  onEnded = createOnGoalEnded({ store: h.view, machine: h.machine, budget: h.budget });
  h.store.insertBacklogItem({
    id: 'i1',
    missionId: 'm1',
    versionId: 'v0',
    sourceKind: 'plan',
    title: 'Fix CI',
    bodyMd: 'make CI green',
    kind: 'code',
    rank: 1,
  });
  h.store.setBacklogState('i1', 'adopted', undefined, null);
  const ended = (goalId: string, s: 'cancelled' | 'failed' = 'cancelled') => {
    status.set(goalId, s);
    goals.ended.add(goalId);
    onEnded?.({ id: goalId, origin: 'mission:m1', costUsd: null }, s, null);
  };
  /** YOLO's `checks_redraft` decision, then the review service's cancel. */
  const redraftEnd = (goalId: string, code = 'weak_spec') => {
    h.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'mission:auto',
      refStore: 'goals',
      refId: `goal-redraft:${goalId}:${code}`,
      payload: { verdict: 'allow', tool: 'goal_redraft', target: goalId, code, refused: [] },
    });
    ended(goalId);
  };
  const run = async () => (await h.bridge.run(h.mission(), CHARTER)).goals[0]?.goalId;
  const item = () => h.store.listBacklog('m1').find((i) => i.id === 'i1');
  const payloads = () =>
    h.store.listEvents('m1').map((e) => ({
      kind: e.kind,
      refId: e.refId,
      p: JSON.parse(e.payloadJson) as Record<string, unknown>,
    }));
  /** Runs the item to its redraft stop: `REDRAFT_CAP + 1` goals, each refused weak_spec. Returns the last goal. */
  const stopByRedrafts = async () => {
    let last = '';
    for (let n = 0; n <= REDRAFT_CAP; n++) {
      last = (await run()) ?? '';
      redraftEnd(last);
    }
    expect(item()).toMatchObject({ state: 'parked', goalId: last });
    return last;
  };
  return { h, goals, status, strong, ended, redraftEnd, run, item, payloads, stopByRedrafts };
}

describe('a strong-now re-queue starts a NEW, linked goal (live 2026-12-09)', () => {
  it('links a fresh goal, and the dead goal never ends again', async () => {
    const r = rig();
    const dead = await r.stopByRedrafts();
    r.strong.add(dead);

    const fresh = await r.run();
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(dead);
    expect(r.item()).toMatchObject({ state: 'in_goal', goalId: fresh });

    // The live sequence was: re-queue, hold, (no goal_created), the dead goal's end again, its hold charged. Now:
    const all = r.payloads();
    const at = all.findIndex((e) => e.refId === `redraft-requeue:${dead}`);
    expect(at).toBeGreaterThan(-1);
    expect(all.slice(at).map((e) => `${e.kind}:${String(e.p.code)}`)).toEqual([
      'fyi:redraft_requeued',
      'fyi:budget_reserved',
      'goal:goal_created',
    ]);
    expect(all[at + 2]?.p.goal_id).toBe(fresh);

    // Next tick (the reconcile runs): the dead goal is not ended a second time, the fresh one keeps running.
    await r.run();
    await r.run();
    const deadEnds = r.payloads().filter((e) => e.p.code === 'goal_ended' && e.p.goal_id === dead);
    expect(deadEnds).toHaveLength(1);
    expect(r.item()).toMatchObject({ state: 'in_goal', goalId: fresh });
  });

  it('counts a goal that ended twice as ONE redraft', async () => {
    const r = rig();
    const first = (await r.run()) ?? '';
    r.redraftEnd(first, 'no_draft');
    expect(redraftEnds(r.h.store.listEvents('m1'), 'i1')).toBe(1);
    // The pre-fix shape: the item linked to the dead goal again, which then ends again.
    r.h.store.setBacklogState('i1', 'in_goal', undefined, first);
    r.ended(first);
    expect(redraftEnds(r.h.store.listEvents('m1'), 'i1')).toBe(1);
    const last = r
      .payloads()
      .filter((e) => e.p.code === 'goal_ended')
      .at(-1)?.p;
    expect(last).toMatchObject({ goal_id: first, item_state: 'adopted', redrafted: true });
  });
});

describe('a hold is charged only for spend made under it', () => {
  it('a repeat end of a goal never charges the hold a later start took', async () => {
    const r = rig();
    const first = (await r.run()) ?? '';
    r.redraftEnd(first, 'no_draft');
    const spentBefore = r.h.store.listReservations('m1').filter((x) => x.state === 'spent');
    expect(spentBefore).toHaveLength(1);
    // A later start's hold, then the dead goal's end again (the live 06:25:35 end).
    const held = await r.h.budget.reserve({
      missionId: 'm1',
      actor: 'mission:m1',
      usd: 1,
      ttlMs: 60_000,
      id: 'goalhold:i1:later',
    });
    expect(held.ok).toBe(true);
    r.h.store.setBacklogState('i1', 'in_goal', undefined, first);
    r.ended(first);
    const later = r.h.store.listReservations('m1').find((x) => x.id === 'goalhold:i1:later');
    expect(later?.state).toBe('held');
    expect(r.h.store.listReservations('m1').filter((x) => x.state === 'spent')).toHaveLength(1);
    expect(r.payloads().filter((e) => e.p.code === 'budget_spent')).toHaveLength(1);
  });

  it('a start whose goal the item will not take gives its hold back and says so', async () => {
    const r = rig();
    // An item still linked to another goal (the pre-fix re-queue): the new goal cannot be linked.
    r.h.store.setBacklogState('i1', 'adopted', undefined, 'goal-old');
    const out = await r.h.bridge.run(r.h.mission(), CHARTER);
    expect(out.goals).toEqual([]);
    const holds = r.h.store.listReservations('m1');
    expect(holds).toHaveLength(1);
    expect(holds[0]?.state).toBe('released');
    const fyi = r.payloads().find((e) => e.p.code === 'goal_link_refused');
    expect(String(fyi?.p.title)).toContain('goal-old');
  });
});

describe('live recovery of the stopped item', () => {
  /** The live end state: the old re-queue used its fyi, its goal ran unlinked and failed, the dead goal ended again. */
  async function liveState() {
    const r = rig();
    const dead = await r.stopByRedrafts();
    r.strong.add(dead);
    r.h.audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'mission:auto',
      refStore: 'goals',
      refId: `redraft-requeue:${dead}`,
      payload: { code: 'redraft_requeued', backlog_item_id: 'i1', goal_id: dead },
    });
    // The old code: parked to adopted with the dead link kept, claimed, a new goal created but never linked.
    r.h.store.setBacklogState('i1', 'in_goal', undefined, dead);
    const orphan = await r.goals.port.create({
      attempt: REDRAFT_CAP + 1,
      missionId: 'm1',
      backlogItemId: 'i1',
      title: 'Fix CI',
      bodyMd: 'x',
      origin: 'mission:m1',
      userId: 'owner-user',
      workspaceKey: 'mission:m1',
      runner: { kind: 'native' },
      maxCostUsd: 1,
    });
    r.status.set(orphan.id, 'failed');
    r.goals.ended.add(orphan.id);
    // The reconcile's repeat end of the dead goal: parked, `redraft_exhausted`.
    r.ended(dead);
    expect(r.item()).toMatchObject({ state: 'parked', goalId: dead });
    expect(
      r
        .payloads()
        .filter((e) => e.p.code === 'goal_ended')
        .at(-1)?.p,
    ).toMatchObject({
      goal_id: dead,
      redraft_exhausted: true,
    });
    return { r, dead, orphan: orphan.id };
  }

  it('re-queues once more on its own, onto a fresh goal past the dead keys, and only once', async () => {
    const { r, dead, orphan } = await liveState();
    const fresh = await r.run();
    expect(fresh).toBeDefined();
    expect([dead, orphan]).not.toContain(fresh);
    expect(r.item()).toMatchObject({ state: 'in_goal', goalId: fresh });
    const lost = r.payloads().find((e) => e.refId === `redraft-requeue:${dead}:lost`);
    expect(lost?.p).toMatchObject({
      code: 'redraft_requeued',
      title: 'the last re-queue never started a goal; retrying with a fresh goal',
    });

    // Bounded: the fresh goal refused under the current rule stops the item, and nothing re-queues it again.
    r.redraftEnd(fresh ?? '');
    expect(r.item()?.state).toBe('parked');
    expect(await r.run()).toBeUndefined();
    expect(await r.run()).toBeUndefined();
    expect(r.item()?.state).toBe('parked');
    expect(r.payloads().filter((e) => e.p.code === 'redraft_requeued')).toHaveLength(2);
  });

  it("the owner's retry of a redraft stop gets a fresh goal", async () => {
    const r = rig();
    const dead = await r.stopByRedrafts();
    const moved = r.h.machine.decideIdea('m1', 'i1', 'retry', 'cli', 'read the planning turn');
    expect(moved).toMatchObject({ state: 'adopted', goalId: null });
    const fresh = await r.run();
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(dead);
    expect(r.item()).toMatchObject({ state: 'in_goal', goalId: fresh });
  });

  it('an owner retry of an item parked by a cancel (not a redraft stop) is still refused', async () => {
    const r = rig();
    const goal = (await r.run()) ?? '';
    r.ended(goal);
    expect(r.item()?.state).toBe('parked');
    expect(() => r.h.machine.decideIdea('m1', 'i1', 'retry', 'cli')).toThrow(/illegal_transition/);
  });
});
