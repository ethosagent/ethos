// Live (mission auth-flow-local, YOLO): the CI-fix item's planner had `node -e`, `sh -c` and `$(…)` refused, ended
// without proposing checks, and YOLO's `checks_redraft` cancelled the goal "so a fresh goal drafts them again". The
// cancel parked the item (`OUTCOME.cancelled`), nothing re-queued it, and its row read its adoption text ("auto-adopted:
// in grant, in budget"). A redraft's cancel now re-queues the item for a NEW goal, at most `REDRAFT_CAP` times, then
// stops with a blocked reason that says why. Enforcers: `createOnGoalEnded`, act/redraft.ts, `ActBridge.#startGoals`,
// `goalPhaseOf`, `missionFeedOf`, `BlockedTracker`.

import { afterEach, describe, expect, it } from 'vitest';
import { createOnGoalEnded } from '../act/goal-ended';
import { REDRAFT_CAP } from '../act/redraft';
import { BlockedTracker } from '../tell/blocked';
import { missionFeedOf } from '../tell/feed';
import { goalPhaseOf } from '../tell/goal-phase';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const REFUSED = ['node -e', 'sh -c', '$(…)'];

function host(over: Parameters<typeof hostSetup>[0]['over'] = undefined) {
  const goals = goalPort();
  const h = hostSetup({
    briefs: briefPort([]).port,
    goals: goals.port,
    level: 2,
    ...(over ? { over } : {}),
  });
  hosts.push(h);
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
  return { h, goals };
}

const run = (h: Host) => h.bridge.run(h.mission(), CHARTER);
const ended = (h: Host) =>
  createOnGoalEnded({ store: h.view, machine: h.machine, budget: h.budget });

/** The `goal_redraft` decision `MissionGoalApprover.#redraft` writes before the review service cancels the goal. */
function redraftDecision(
  h: Host,
  goalId: string,
  refused: string[] = REFUSED,
  code = 'no_draft',
): void {
  h.audit.append({
    missionId: 'm1',
    kind: 'decision',
    actor: 'mission:auto',
    refStore: 'goals',
    refId: `goal-redraft:${goalId}:${code}`,
    payload: {
      verdict: 'allow',
      mode: 'yolo',
      tool: 'goal_redraft',
      via: 'mission_yolo',
      policy: 'checks_redraft',
      target: goalId,
      code,
      refused,
      reasoning: 'rejected',
    },
  });
}

const item = (h: Host) => h.store.listBacklog('m1').find((i) => i.id === 'i1');
const goalEnds = (h: Host) =>
  h.store
    .listEvents('m1')
    .filter((e) => e.kind === 'goal')
    .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
    .filter((p) => p.code === 'goal_ended');

describe("a YOLO redraft's cancel gets a fresh goal", () => {
  it('re-queues the item, the next start is a new goal briefed with what was refused', async () => {
    const { h, goals } = host();
    const first = (await run(h)).goals[0]?.goalId ?? '';
    redraftDecision(h, first);
    ended(h)({ id: first, origin: 'mission:m1', costUsd: 0.1 }, 'cancelled', null);

    expect(item(h)).toMatchObject({ state: 'adopted', goalId: null });
    expect(goalEnds(h).at(-1)).toMatchObject({
      item_state: 'adopted',
      redrafted: true,
      why: 'Planning drafted no checks (3 commands refused: node -e, sh -c, $(…)); retrying with a fresh goal',
    });

    // The work row says why, not "Blocked (auto-adopted: ...)".
    const events = h.store.listEvents('m1');
    const row = goalPhaseOf(item(h) ?? ({} as never), null, null, events);
    expect(row).toEqual({
      phase: 'retrying',
      reason:
        'Planning drafted no checks (3 commands refused: node -e, sh -c, $(…)); retrying with a fresh goal',
    });
    // The feed says the same.
    const feed = missionFeedOf({ events, items: new Map([['i1', { n: 1, title: 'Fix CI' }]]) });
    const line = feed.find((r) => r.itemId === 'i1' && r.tone === 'warning')?.sentence ?? '';
    expect(line).toContain('Fix CI');
    expect(line).toContain(
      ': Planning drafted no checks (3 commands refused: node -e, sh -c, $(…)); retrying with a fresh goal.',
    );

    const second = (await run(h)).goals[0]?.goalId ?? '';
    expect(second).not.toBe(first);
    // Exactly one fresh goal, linked: the normal (under-cap) re-queue never starts two.
    expect(item(h)).toMatchObject({ state: 'in_goal', goalId: second });
    expect(goals.calls).toHaveLength(2);
    await run(h);
    expect(goals.calls).toHaveLength(2);
    expect(goals.calls.at(-1)?.attempt).toBe(1);
    expect(goals.calls.at(-1)?.bodyMd).toContain('## Previous attempt');
    expect(goals.calls.at(-1)?.bodyMd).toContain(
      'Planning drafted no checks; commands using node -e / sh -c / $(…) are refused unattended: write scripts to files with the file-write tool and run them with plain commands',
    );
  });

  it(`stops after ${REDRAFT_CAP} redrafts with a blocked reason that says why, not an owner question`, async () => {
    const { h, goals } = host();
    for (let n = 1; n <= REDRAFT_CAP + 1; n++) {
      const goalId = (await run(h)).goals[0]?.goalId ?? '';
      redraftDecision(h, goalId);
      ended(h)({ id: goalId, origin: 'mission:m1', costUsd: 0 }, 'cancelled', null);
      expect(item(h)?.state).toBe(n <= REDRAFT_CAP ? 'adopted' : 'parked');
    }
    expect(new Set(goals.calls.map((c) => c.attempt ?? 0))).toEqual(new Set([0, 1, 2]));
    expect(goalEnds(h).at(-1)).toMatchObject({
      item_state: 'parked',
      redraft_exhausted: true,
      why: 'The planner drafted no checks 3 times: 3 commands refused: node -e, sh -c, $(…)',
    });

    const tracker = new BlockedTracker({ store: h.view, audit: h.audit });
    tracker.observe(h.mission(), CHARTER, { start: undefined, budget: {} });
    const blocked = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'blocked')
      .map((e) => JSON.parse(e.payloadJson) as { code: string; sentence?: string; fix?: string });
    const open = blocked.find((b) => b.code === 'checks_redraft_exhausted');
    expect(open?.sentence).toContain(
      'Fix CI stopped. The planner drafted no checks 3 times: 3 commands refused: node -e, sh -c, $(…).',
    );
    expect(open?.fix).toContain('ethos missions idea m1 i1 retry');
    expect(h.store.listEvents('m1').some((e) => e.kind === 'question')).toBe(false);

    // The parked row shows why it was parked.
    const row = goalPhaseOf(item(h) ?? ({} as never), null, null, h.store.listEvents('m1'));
    expect(row.phase).toBe('blocked');
    expect(row.reason).toBe(
      'The planner drafted no checks 3 times: 3 commands refused: node -e, sh -c, $(…)',
    );
  });

  // Owner decision 2026-12-09 changed what a strong check is: a weak_spec refusal of a draft that is strong now
  // was a refusal under the old rule, so it does not stop the item. Enforcer: `releaseRedraftParks` `draftStrongNow`.
  it.each([
    [true, 'goes back onto a fresh goal'],
    [false, 'stays stopped'],
  ])('weak_spec-stopped item, draft strong now=%s: %s', async (strong) => {
    const asked: string[] = [];
    const { h, goals } = host({
      draftStrongNow: (goalId) => {
        asked.push(goalId);
        return strong;
      },
    });
    let last = '';
    for (let n = 1; n <= REDRAFT_CAP + 1; n++) {
      last = (await run(h)).goals[0]?.goalId ?? '';
      redraftDecision(h, last, [], 'weak_spec');
      ended(h)({ id: last, origin: 'mission:m1', costUsd: 0 }, 'cancelled', null);
    }
    expect(goalEnds(h).at(-1)).toMatchObject({ item_state: 'parked', redraft_exhausted: true });
    const before = goals.calls.length;
    const next = (await run(h)).goals[0]?.goalId;
    expect(asked).toContain(last);
    if (!strong) {
      expect(next).toBeUndefined();
      expect(item(h)?.state).toBe('parked');
      return;
    }
    expect(next).toBeDefined();
    expect(next).not.toBe(last);
    expect(item(h)).toMatchObject({ state: 'in_goal', goalId: next });
    expect(goals.calls.length).toBe(before + 1);
    const fyi = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'fyi')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
      .find((p) => p.code === 'redraft_requeued');
    expect(fyi?.title).toBe(
      'the drafted checks are strong under the current rule; retrying with a fresh goal',
    );
  });

  it("an owner's cancel still parks, and the row shows the park, not the adoption text", async () => {
    const { h } = host();
    h.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'mission:auto',
      refId: 'i1',
      payload: { decision: 'adopt', reason: 'auto-adopted: in grant, in budget' },
    });
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)({ id: goalId, origin: 'mission:m1', costUsd: 0 }, 'cancelled', null);
    expect(item(h)?.state).toBe('parked');
    const row = goalPhaseOf(item(h) ?? ({} as never), null, null, h.store.listEvents('m1'));
    expect(row).toEqual({ phase: 'blocked', reason: 'its goal was cancelled' });
  });

  it('releases an item a redraft cancel parked before the fix, onto a new goal', async () => {
    const { h, goals } = host();
    const first = (await run(h)).goals[0]?.goalId ?? '';
    redraftDecision(h, first);
    // The old behaviour: the cancel parked the item.
    h.machine.settleBacklogForGoal(first, 'parked', {
      status: 'cancelled',
      verificationLevel: null,
    });
    expect(item(h)?.state).toBe('parked');

    const second = (await run(h)).goals[0]?.goalId ?? '';
    expect(second).not.toBe('');
    expect(second).not.toBe(first);
    expect(item(h)).toMatchObject({ state: 'in_goal', goalId: second });
    expect(goals.calls.at(-1)?.attempt).toBe(1);
    const fyi = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'fyi')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
      .find((p) => p.code === 'redraft_requeued');
    expect(fyi?.title).toBe(
      'Planning drafted no checks (3 commands refused: node -e, sh -c, $(…)); retrying with a fresh goal',
    );
  });
});
