// Review B1: the owner adopts or rejects a proposed backlog item in one transaction (a `decision`
// event plus the item's state), so a later `would_build` has a parent.

import { describe, expect, it } from 'vitest';
import { ShadowBridge } from '../act/bridge';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { realSetup, thrown } from './real-fixtures';

async function setup() {
  const s = realSetup();
  const saved = await s.service.save({
    yaml: yamlOf(charterDoc({ id: 'm1', level: 0 })),
    actor: OWNER,
  });
  if (!saved.ok) throw new Error(saved.message);
  s.machine.transition(
    'm1',
    { state: 'active', expectedCharterSha256: s.row().charterSha256 },
    OWNER.id,
  );
  const item = s.store.insertBacklogItem({
    id: 'b1',
    missionId: 'm1',
    sourceKind: 'discovery',
    sourceRef: 'finding:f1',
    title: 'Add a streak counter',
    bodyMd: 'users like streaks',
    kind: 'other',
    rank: 1,
  });
  const announced = s.audit.append({
    missionId: 'm1',
    kind: 'backlog_item',
    actor: 'system',
    payload: { backlogItemId: item.id, sourceKind: 'discovery', sourceRef: 'finding:f1' },
  });
  return { ...s, announced };
}

describe('MissionStateMachine.decideIdea', () => {
  it('adopt writes a decision event and moves the item together', async () => {
    const s = await setup();
    const moved = s.machine.decideIdea('m1', 'b1', 'adopt', OWNER.id, 'fits the outcome');
    expect(moved.state).toBe('adopted');
    const decision = s.store.listEvents('m1').find((e) => e.kind === 'decision');
    expect(decision).toMatchObject({
      actor: OWNER.id,
      refStore: 'missions',
      refId: 'b1',
      parentId: s.announced.id,
    });
    expect(JSON.parse(decision?.payloadJson ?? '{}')).toMatchObject({
      decision: 'adopt',
      reason: 'fits the outcome',
    });
    expect(moved.decisionEventId).toBe(decision?.id);
  });

  it('reject records the decision and keeps the item out of the shadow bridge', async () => {
    const s = await setup();
    expect(s.machine.decideIdea('m1', 'b1', 'reject', OWNER.id).state).toBe('rejected');
    const bridge = new ShadowBridge({
      store: s.view,
      audit: s.audit,
      estimateUsd: () => 1,
    });
    const charter = { grant: {} } as Parameters<ShadowBridge['run']>[1];
    expect(bridge.run(s.row(), charter)).toEqual([]);
  });

  it('an adopted item gives would_build a parent: the decision event', async () => {
    const s = await setup();
    s.machine.decideIdea('m1', 'b1', 'adopt', OWNER.id);
    const bridge = new ShadowBridge({ store: s.view, audit: s.audit, estimateUsd: () => 1 });
    const charter = { grant: {} } as Parameters<ShadowBridge['run']>[1];
    expect(bridge.run(s.row(), charter)).toEqual(['b1']);
    const events = s.store.listEvents('m1');
    const decision = events.find((e) => e.kind === 'decision');
    const build = events.find((e) => e.kind === 'would_build');
    expect(build?.parentId).toBe(decision?.id);
  });

  it('refuses a non-owner actor and writes nothing', async () => {
    const s = await setup();
    const before = s.store.listEvents('m1').length;
    for (const actor of ['system', 'mission:m1', 'reviewer', 'owner::x'] as const) {
      expect(thrown(() => s.machine.decideIdea('m1', 'b1', 'adopt', actor))).toMatch(
        /^owner_required/,
      );
    }
    expect(s.store.listEvents('m1')).toHaveLength(before);
    expect(s.store.listBacklog('m1')[0]?.state).toBe('proposed');
  });

  it('decides an item once', async () => {
    const s = await setup();
    s.machine.decideIdea('m1', 'b1', 'adopt', OWNER.id);
    expect(thrown(() => s.machine.decideIdea('m1', 'b1', 'reject', OWNER.id))).toMatch(
      /^illegal_transition/,
    );
    expect(s.store.listEvents('m1').filter((e) => e.kind === 'decision')).toHaveLength(1);
  });

  it('refuses an unknown item, another mission and a stopped mission', async () => {
    const s = await setup();
    expect(thrown(() => s.machine.decideIdea('m1', 'nope', 'adopt', OWNER.id))).toMatch(
      /^backlog_item_not_found/,
    );
    expect(thrown(() => s.machine.decideIdea('other', 'b1', 'adopt', OWNER.id))).toMatch(
      /^mission_not_found/,
    );
    s.machine.transition('m1', { state: 'stopped' }, OWNER.id);
    expect(thrown(() => s.machine.decideIdea('m1', 'b1', 'adopt', OWNER.id))).toMatch(
      /^illegal_transition/,
    );
  });

  it('a failed state write rolls the decision event back', async () => {
    const s = await setup();
    const original = s.store.setBacklogState.bind(s.store);
    s.store.setBacklogState = () => {
      throw new Error('disk full');
    };
    expect(thrown(() => s.machine.decideIdea('m1', 'b1', 'adopt', OWNER.id))).toBe('disk full');
    s.store.setBacklogState = original;
    expect(s.store.listEvents('m1').some((e) => e.kind === 'decision')).toBe(false);
    expect(s.store.listBacklog('m1')[0]?.state).toBe('proposed');
  });
});
