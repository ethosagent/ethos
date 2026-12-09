// P2: the Act bridge adopts the planner's items of the current version under D4's conditions, and
// starts at most one code goal at a time per mission (one shared box and repo). Enforcers:
// `adoptPlanItems`, `scopeOpen` (current-version exemption), `ActBridge.#startGoals`.

import { describe, expect, it } from 'vitest';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

/** v0 locked by the activation, plus plan items inserted as the planner writes them. */
async function seeded(
  mode: 'standard' | 'yolo',
  items: Array<{ id: string; body: string; kind?: 'code' | 'other' }>,
): Promise<World> {
  const w = world(mode, { versions: [V0] });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  items.forEach((it, index) => {
    w.h.store.insertBacklogItem({
      id: it.id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: it.id,
      bodyMd: it.body,
      kind: it.kind ?? 'other',
      rank: index + 1,
    });
  });
  return w;
}

const decisions = (w: World) => w.h.store.listEvents('m1').filter((e) => e.kind === 'decision');

describe('the tick runs the planner between advance and the bridge', () => {
  it('one YOLO tick locks v0, plans it, adopts the plan and starts its goal', async () => {
    const w = world('yolo', {
      versions: [V0],
      planLlm: {
        draft: async () => ({
          items: [{ title: 'Form', bodyMd: 'Build the form', check: 'it renders', kind: 'other' }],
        }),
      },
    });
    const res = await w.runner.tick();
    expect(res.missions[0]?.outcome).toBe('acted');
    const [item] = w.h.store.listBacklog('m1');
    expect(item).toMatchObject({ sourceKind: 'plan', versionId: 'v0', state: 'in_goal' });
    expect(w.goals.calls.map((c) => c.backlogItemId)).toEqual([item?.id]);
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('in_progress');
  });
});

describe('the grant check reads the title as well as the body (review 3, L7)', () => {
  it('YOLO rejects an item whose title names an out-of-grant remote and whose body is harmless', async () => {
    const w = await seeded('yolo', [{ id: 'Push to git:/srv/other.git', body: 'Do the work' }]);
    const ran = await w.h.bridge.run(w.h.mission(), w.c);
    expect(ran.adopted).toEqual([]);
    expect(w.h.store.listBacklog('m1')[0]?.state).toBe('rejected');
  });
});

describe('plan item adoption', () => {
  it('YOLO adopts an in-grant, in-budget plan item as mission:auto and starts its goal', async () => {
    const w = await seeded('yolo', [{ id: 'p1', body: 'Build the sign-up form' }]);
    const ran = await w.h.bridge.run(w.h.mission(), w.c);
    expect(ran.adopted).toEqual(['p1']);
    expect(ran.goals.map((g) => g.itemId)).toEqual(['p1']);
    expect(w.h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
    expect(decisions(w).map((e) => [e.actor, e.refId])).toEqual([['mission:auto', 'p1']]);
  });

  it('YOLO rejects an out-of-grant plan item with a reason and an fyi', async () => {
    const w = await seeded('yolo', [{ id: 'p1', body: 'Push to git:/srv/other.git' }]);
    const ran = await w.h.bridge.run(w.h.mission(), w.c);
    expect(ran.adopted).toEqual([]);
    expect(ran.goals).toEqual([]);
    expect(w.h.store.listBacklog('m1')[0]?.state).toBe('rejected');
    const [d] = decisions(w);
    expect(d?.actor).toBe('mission:auto');
    expect(JSON.parse(d?.payloadJson ?? '{}')).toMatchObject({ decision: 'reject' });
    expect(JSON.parse(d?.payloadJson ?? '{}').reason).toContain('out_of_grant');
    const fyi = w.h.store
      .listEvents('m1')
      .find((e) => e.payloadJson.includes('plan_item_rejected'));
    expect(fyi?.refId).toBe('p1');
  });

  it('standard mode adopts an in-grant item as the mission and leaves an out-of-grant one proposed', async () => {
    const w = await seeded('standard', [
      { id: 'p1', body: 'Build the sign-up form' },
      { id: 'p2', body: 'Push to git:/srv/other.git' },
    ]);
    const ran = await w.h.bridge.run(w.h.mission(), w.c);
    expect(ran.adopted).toEqual(['p1']);
    const states = Object.fromEntries(w.h.store.listBacklog('m1').map((i) => [i.id, i.state]));
    expect(states).toEqual({ p1: 'in_goal', p2: 'proposed' });
    expect(decisions(w).map((e) => e.actor)).toEqual(['mission:m1']);
    expect(
      w.h.store.listEvents('m1').some((e) => e.payloadJson.includes('plan_item_rejected')),
    ).toBe(false);
  });

  it('an item of an older version is not adopted', async () => {
    const w = await seeded('yolo', []);
    w.h.store.insertBacklogItem({
      id: 'stray',
      missionId: 'm1',
      versionId: 'v9',
      sourceKind: 'plan',
      title: 'stray',
      bodyMd: 'x',
      kind: 'other',
      rank: 1,
    });
    expect((await w.h.bridge.run(w.h.mission(), w.c)).adopted).toEqual([]);
    expect(w.h.store.listBacklog('m1')[0]?.state).toBe('proposed');
  });

  it('starts one code goal at a time, then the next once the first ends', async () => {
    const w = await seeded('yolo', [
      { id: 'c1', body: 'Add the form', kind: 'code' },
      { id: 'c2', body: 'Add the page', kind: 'code' },
      { id: 'o1', body: 'Write the notes', kind: 'other' },
    ]);
    const first = await w.h.bridge.run(w.h.mission(), w.c);
    expect(first.goals.map((g) => g.itemId)).toEqual(['c1', 'o1']);
    const states = () =>
      Object.fromEntries(w.h.store.listBacklog('m1').map((i) => [i.id, i.state]));
    expect(states()).toEqual({ c1: 'in_goal', c2: 'adopted', o1: 'in_goal' });
    // A second tick while c1 is in flight starts nothing more.
    expect((await w.h.bridge.run(w.h.mission(), w.c)).goals).toEqual([]);
    w.h.machine.settleBacklogForGoal(first.goals[0]?.goalId ?? '', 'done', {
      status: 'completed',
      verificationLevel: 'verified',
    });
    expect((await w.h.bridge.run(w.h.mission(), w.c)).goals.map((g) => g.itemId)).toEqual(['c2']);
  });
});
