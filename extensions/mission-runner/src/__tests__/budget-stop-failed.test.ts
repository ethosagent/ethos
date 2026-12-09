// One handling for every cost-cap stop. The goal runner ends a goal at its cost cap two ways: `interrupted` with
// "Budget limit reached" (budget-stop.test.ts) and `failed` with "Stopped at the goal's cost cap" (goal-runner
// `COST_CAP_PREFIX`, the cap counting earlier attempts). Live (mission auth-flow-local, item 9): the hold was $7.71,
// sized to what was left of the mission's own $60 day; the goal stopped at $7.84 and ended `failed`; the item was
// failed, diagnosed `goal_budget` ("raise usd_per_goal", counted) and the version read "cannot finish ... asks
// nothing of you". Both stops now go through `settleBudgetStops` (act/budget-stop.ts): told once with the limit that
// bound, the item waits on its goal, then starts again with a fresh goal by itself, never a counted failure.

import type { MissionEvent } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { MissionBudget } from '../act/budget';
import { budgetStopReason, parseBudgetStop } from '../act/budget-stop';
import { countedDiagnoses, diagnosesOf } from '../act/diagnose';
import { COST_CAP_TEXT_PREFIX, createOnGoalEnded, type EndedGoalRow } from '../act/goal-ended';
import { retryCounts } from '../retry-item';
import { BlockedTracker } from '../tell/blocked';
import { goalPhaseOf } from '../tell/goal-phase';
import { versionStopCopy, versionStopDetail } from '../tell/stop-copy';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const CAP_TEXT = `${COST_CAP_TEXT_PREFIX}: spent $7.84 of $7.71.`;

/** One adopted item under YOLO; the mission's day is `state.dayUsd`, the item's estimate (`usd_per_goal`) `state.want`. */
function rig(opts: { want?: number } = {}) {
  const state = { dayUsd: 60, want: opts.want ?? 10 };
  let goal: EndedGoalRow = { status: 'running' };
  const goals = goalPort();
  const h = hostSetup({
    mode: 'yolo',
    briefs: briefPort([]).port,
    goals: goals.port,
    over: {
      caps: async () => ({ dayUsd: state.dayUsd, globalDayUsd: 1000 }),
      estimateUsd: () => state.want,
      goalWorkOf: () => goal,
    },
  });
  hosts.push(h);
  h.store.insertBacklogItem({
    id: 'o1',
    missionId: 'm1',
    sourceKind: 'owner',
    title: 'Chromium e2e',
    bodyMd: 'x',
    kind: 'other',
    rank: 1,
  });
  h.machine.decideIdea('m1', 'o1', 'adopt', 'web:admin');
  const ended = createOnGoalEnded({ store: h.view, machine: h.machine, budget: h.budget });
  return { h, goals, state, ended, setGoal: (g: EndedGoalRow) => (goal = g) };
}

async function spendEarlier(h: Host, usd: number): Promise<void> {
  const other = new MissionBudget({
    store: h.store,
    audit: h.audit,
    caps: async () => ({ dayUsd: 1000, globalDayUsd: 1000 }),
  });
  const r = await other.reserve({
    missionId: 'm1',
    actor: 'mission:m1',
    usd,
    ttlMs: 3_600_000,
    id: 'x',
  });
  expect(r.ok).toBe(true);
  other.settle('x', usd, 'mission:m1');
}

const run = (h: Host) => h.bridge.run(h.mission(), CHARTER);
const payloads = (h: Host, kind: MissionEvent['kind']) =>
  h.store
    .listEvents('m1')
    .filter((e) => e.kind === kind)
    .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
const failedCap = (): EndedGoalRow => ({
  status: 'failed',
  origin: 'mission:m1',
  costUsd: 7.84,
  maxCostUsd: 7.71,
  errorText: CAP_TEXT,
});

/** The live start: $52.29 of the mission's $60 day already spent, so the goal is sized to $7.71. */
async function started(want?: number) {
  const r = rig(want === undefined ? {} : { want });
  await spendEarlier(r.h, 52.29);
  await run(r.h);
  expect(r.goals.calls[0]?.maxCostUsd).toBeCloseTo(7.71, 2);
  return r;
}

/** The goal ends `failed` at its cap, reported through the goal runner's notifier. */
function stopAtCap(r: Awaited<ReturnType<typeof started>>): void {
  r.setGoal(failedCap());
  r.goals.ended.add('goal-1');
  r.ended(
    { id: 'goal-1', origin: 'mission:m1', costUsd: 7.84, errorText: CAP_TEXT },
    'failed',
    null,
  );
}

describe('the live sequence: a failed cap stop on the mission day left', () => {
  it('is a budget wait: the item waits on its goal, the mission day is named, nothing is diagnosed or counted', async () => {
    const r = await started();
    stopAtCap(r);
    // The goal's end settles the hold at what it spent; the item stays with its goal, never `failed`.
    const item = () => r.h.store.listBacklog('m1')[0];
    expect(item()).toMatchObject({ state: 'in_goal', goalId: 'goal-1' });
    const hold = r.h.store.listReservations('m1').find((x) => x.id.startsWith('goalhold:'));
    expect(hold).toMatchObject({ state: 'spent' });
    expect(hold?.spentUsd).toBeCloseTo(7.84, 2);
    const out = await run(r.h);
    expect(out.budgetStopped).toMatchObject({
      itemId: 'o1',
      bound: 'day',
      spentUsd: 7.84,
      capUsd: 7.71,
    });
    expect(item()?.state).toBe('in_goal');
    const told = payloads(r.h, 'goal').filter((p) => p.code === 'goal_budget_stopped');
    expect(told).toHaveLength(1);
    expect(String(told[0]?.sentence)).toContain("today's limit for this mission");
    expect(String(told[0]?.fix)).toContain('grant.spend.usd_per_day');
    expect(String(told[0]?.fix)).toContain('00:00 UTC');
    expect(String(told[0]?.fix)).not.toContain('usd_per_goal');
    expect(payloads(r.h, 'item_diagnosed')).toEqual([]);
    // The row says it waits for budget, not that it failed.
    const phase = goalPhaseOf(item() as never, { status: 'failed', errorText: CAP_TEXT }, null, []);
    expect(phase.phase).toBe('blocked');
    expect(phase.reason).toContain('$7.84 of $7.71');
  });

  it('starts again by itself with a fresh goal once the day allows: no retry counted, no diagnosis', async () => {
    const r = await started();
    stopAtCap(r);
    await run(r.h);
    expect(r.goals.calls).toHaveLength(1);
    // The owner raises `usd_per_day` (`ethos missions save charter.yaml --confirm-widen`); the 00:00 UTC reset acts alike.
    r.state.dayUsd = 80;
    const out = await run(r.h);
    expect(out.budgetStopped).toBeUndefined();
    expect(r.goals.calls[1]).toMatchObject({ maxCostUsd: 10, attempt: 1 });
    expect(r.h.store.listBacklog('m1')[0]).toMatchObject({ state: 'in_goal', goalId: 'goal-2' });
    const ends = payloads(r.h, 'goal').filter((p) => p.code === 'goal_ended');
    expect(ends).toMatchObject([
      { goal_id: 'goal-1', status: 'failed', item_state: 'adopted', budget_stop: true },
    ]);
    const events = r.h.store.listEvents('m1');
    expect(retryCounts(events, 'o1').total).toBe(0);
    expect(payloads(r.h, 'item_diagnosed')).toEqual([]);
  });
});

describe("a stop at the goal's own cap", () => {
  it('still asks the owner: usd_per_goal is named, room alone never starts a second goal', async () => {
    const r = await started(7.71);
    stopAtCap(r);
    r.state.dayUsd = 1000;
    const out = await run(r.h);
    expect(out.budgetStopped?.bound).toBe('per_goal');
    expect(r.goals.calls).toHaveLength(1);
    const told = payloads(r.h, 'goal').find((p) => p.code === 'goal_budget_stopped');
    expect(String(told?.fix)).toContain('This is a stop, not a wait');
    expect(String(told?.fix)).toContain('grant.spend.usd_per_goal');
    expect(String(told?.fix)).toContain('owner only');
    // The owner raises usd_per_goal: the estimate grows and a fresh goal starts.
    r.state.want = 12;
    await run(r.h);
    expect(r.goals.calls[1]).toMatchObject({ maxCostUsd: 12, attempt: 1 });
  });
});

describe('live recovery: an item failed and diagnosed goal_budget before the fix', () => {
  /** What the old code left: the item `failed` on its cap-stopped goal, a counted `goal_budget` block diagnosis. */
  async function oldState() {
    const r = await started();
    r.setGoal(failedCap());
    r.goals.ended.add('goal-1');
    r.h.machine.settleBacklogForGoal('goal-1', 'failed', {
      status: 'failed',
      verificationLevel: null,
      extra: { reason: 'budget_exceeded', error: CAP_TEXT },
    });
    const hold = r.h.store.listReservations('m1').find((x) => x.id.startsWith('goalhold:'));
    r.h.budget.settle(hold?.id ?? '', 7.84, 'mission:m1');
    r.h.audit.append({
      missionId: 'm1',
      kind: 'item_diagnosed',
      actor: 'mission:auto',
      refStore: 'missions',
      refId: 'diagnose:o1:goal-1',
      payload: {
        item_id: 'o1',
        goal_id: 'goal-1',
        cause: 'environment',
        rule: 'goal_budget',
        summary: 'the goal hit its spending ceiling',
        evidence_excerpt: CAP_TEXT,
        action: 'block',
        fix: 'raise `grant.spend.usd_per_goal` in the mission file, then Retry',
        ethos_bug: false,
        counted: true,
      },
    });
    expect(r.h.store.listBacklog('m1')[0]?.state).toBe('failed');
    return r;
  }

  it('the old diagnosis is re-read as a budget stop: not counted', async () => {
    const r = await oldState();
    const events = r.h.store.listEvents('m1');
    expect(diagnosesOf(events, 'o1')[0]?.counted).toBe(false);
    expect(countedDiagnoses(events, 'o1')).toBe(0);
  });

  it('the first tick after restart: back to waiting on its goal, told once with the mission day, no diagnosis block', async () => {
    const r = await oldState();
    const out = await run(r.h);
    expect(r.h.store.listBacklog('m1')[0]).toMatchObject({ state: 'in_goal', goalId: 'goal-1' });
    expect(out.budgetStopped).toMatchObject({ itemId: 'o1', bound: 'day' });
    expect(payloads(r.h, 'goal').filter((p) => p.code === 'goal_budget_stopped')).toHaveLength(1);
    // A second tick neither tells it again nor lets the seed-relink repair requeue it.
    await run(r.h);
    expect(r.h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
    expect(payloads(r.h, 'goal').filter((p) => p.code === 'goal_budget_stopped')).toHaveLength(1);
    expect(payloads(r.h, 'item_diagnosed')).toHaveLength(1);
    const tracker = new BlockedTracker({ store: r.h.view, audit: r.h.audit });
    tracker.observe(r.h.mission(), CHARTER, { budget: { stopped: out.budgetStopped } });
    const opened = payloads(r.h, 'blocked')
      .filter((p) => p.cleared === false)
      .map((p) => p.code);
    expect(opened).toContain('goal_budget_stopped');
    expect(opened).not.toContain('diagnosis_blocked');
    expect(opened).not.toContain('all_items_parked');
  });

  it('then starts again with a fresh goal once the day allows, no retry counted', async () => {
    const r = await oldState();
    await run(r.h);
    r.state.dayUsd = 80;
    await run(r.h);
    expect(r.goals.calls[1]).toMatchObject({ maxCostUsd: 10, attempt: 1 });
    expect(r.h.store.listBacklog('m1')[0]).toMatchObject({ state: 'in_goal', goalId: 'goal-2' });
    expect(retryCounts(r.h.store.listEvents('m1'), 'o1').total).toBe(0);
  });
});

describe('the words', () => {
  it('reads the failed stop text as a cap stop', () => {
    expect(parseBudgetStop(CAP_TEXT)).toEqual({ spentUsd: 7.84, capUsd: 7.71 });
    expect(budgetStopReason(CAP_TEXT)).toContain('$7.84 of $7.71');
  });

  it('all_items_parked under YOLO never says "asks nothing of you" when an item needs the owner', () => {
    for (const state of ['failed', 'parked']) {
      const { fix } = versionStopCopy(
        'm1',
        versionStopDetail(true, [{ id: 'plan-1', title: 'Chromium e2e', state }]),
      );
      expect(fix).not.toContain('asks nothing of you');
      expect(fix).toContain('needs you');
      expect(fix).toContain('`ethos missions idea m1 plan-1 retry`');
    }
    // Only items it turned down: that stop asks nothing of the owner.
    const turned = versionStopCopy(
      'm1',
      versionStopDetail(true, [
        { id: 'p2', title: 'CI', state: 'rejected', reason: 'scope_locked' },
      ]),
    );
    expect(turned.fix).toContain('asks nothing of you');
  });
});
