// Task 2.6a: under `mode: yolo` (and `missions.allowYolo`) nothing ever waits for the owner. Every
// asking point is decided by the mission, every refusal kind refuses instead of asking, and the
// other items advance on the next tick. Enforcers: `MissionDecisionService.ask` (an FYI, never a
// question, under YOLO), `MissionAutoDecider.answer` (allow or refuse, never `asked`),
// `MissionVersions.advance` (locks the next version itself) and `MissionRunner.tick`.
//
// Hardline commands, personality deny rules and taint never reach the decider at all (they are
// refused before `missionAsk` is consulted); the predicate-level half of this guarantee is pinned in
// `packages/wiring/src/__tests__/mission-yolo-never-waits-predicate.test.ts`, which may import the
// real predicate where an extension may not.

import { describe, expect, it } from 'vitest';
import { argsShaOf } from '../act/approval-text';
import { OPEN_CONSTITUTION } from './fixtures';
import { type World, world } from './question-fixtures';

/** Nothing the owner could be waiting on: no open question, no item parked for one. */
function assertNoOwnerWait(w: World) {
  expect(w.questions.open('m1')).toEqual([]);
  expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'question')).toEqual([]);
  expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
  expect(w.h.mission().state).toBe('active');
}

const V0 = { id: 'v0', done_when: 'sign-up works' };
const V1 = { id: 'v1', done_when: 'payments work' };

function seedVersions(w: World) {
  w.h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v0',
    ordinal: 0,
    title: 'v0',
    doneWhenMd: V0.done_when,
  });
  w.h.store.setVersionState('m1', 'v0', 'achieved');
  w.h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v1',
    ordinal: 1,
    title: 'v1',
    doneWhenMd: V1.done_when,
  });
}

describe('under YOLO nothing waits for the owner', () => {
  it('every asking point and every refusal kind is decided, never asked', async () => {
    const w = world('yolo');
    const flagged = await w.decider.answer(
      w.call('terminal', { command: 'rm -rf build' }),
      'danger',
    );
    expect(flagged.verdict).toBe('allow');
    assertNoOwnerWait(w);
    const out = await w.decider.answer(w.call('pr_open', { repo: 'other/x' }), 'danger');
    expect(out.verdict).toBe('refuse');
    assertNoOwnerWait(w);
    const cap = await w.decider.answer(w.call('spend_tool', { usd: 999 }), 'danger');
    // At level 1 a spend is above the level before its cap is read (`over_cap` is pinned by
    // `mission-irreversible.test.ts` at level 4); either way it is a refusal, not a question.
    expect(cap).toEqual({ verdict: 'refuse', why: 'above_level' });
    assertNoOwnerWait(w);
    const irreversible = await w.decider.answer(w.call('pay', { usd: 1 }), 'danger');
    expect(irreversible.verdict).toBe('refuse');
    assertNoOwnerWait(w);
    const asked = await w.questions.ask({
      missionId: 'm1',
      text: 'Start version v1?',
      options: [{ label: 'Start', approve: true }, { label: 'Not yet' }],
      recommended: 0,
    });
    expect(asked.kind).toBe('fyi');
    assertNoOwnerWait(w);
    const kinds = w.h.store.listEvents('m1').map((e) => `${e.kind}:${e.actor}`);
    expect(kinds).toContain('fyi:mission:auto');
    expect(kinds).toContain('decision:mission:auto');
  });

  it('items advance on every tick and none is ever parked for the owner', async () => {
    const w = world('yolo');
    w.addAdopted('item-a');
    w.addAdopted('item-b');
    const first = await w.runner.tick();
    expect(first.missions[0]?.outcome).toBe('acted');
    expect(w.goals.calls.map((c) => c.backlogItemId).sort()).toEqual(['item-a', 'item-b']);
    assertNoOwnerWait(w);
    w.addAdopted('item-c');
    await w.runner.tick();
    expect(w.goals.calls.map((c) => c.backlogItemId)).toContain('item-c');
    assertNoOwnerWait(w);
  });

  it('the first tick locks v0 on the activation sha, as mission:auto, with no question', async () => {
    const w = world('yolo');
    await w.runner.tick();
    expect(w.h.store.getVersion('m1', 'v0')?.state).toMatch(/^(locked|in_progress)$/);
    const locked = w.h.store.listEvents('m1').find((e) => e.kind === 'version_locked');
    expect(locked?.actor).toBe('mission:auto');
    assertNoOwnerWait(w);
  });

  it('version vN achieved: vN+1 is locked and its first goal started with no owner input', async () => {
    const w = world('yolo', { versions: [V0, V1] });
    seedVersions(w);
    w.addAdopted('first-v1-goal', 'v1');
    await w.runner.tick();
    const v1 = w.h.store.getVersion('m1', 'v1');
    expect(v1?.state === 'locked' || v1?.state === 'in_progress').toBe(true);
    expect(v1?.specSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(w.goals.calls.map((c) => c.backlogItemId)).toEqual(['first-v1-goal']);
    const events = w.h.store.listEvents('m1');
    expect(events.some((e) => e.kind === 'version_locked' && e.actor === 'mission:auto')).toBe(
      true,
    );
    assertNoOwnerWait(w);
  });
});

describe('under standard mode the same version waits for the owner', () => {
  it('asks once, does not lock, and the rest of the mission continues', async () => {
    const w = world('standard', { versions: [V0, V1] });
    seedVersions(w);
    w.addAdopted('other-work');
    await w.runner.tick();
    await w.runner.tick();
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
    expect(w.questions.open('m1')).toHaveLength(1);
    expect(w.goals.calls.map((c) => c.backlogItemId)).toEqual(['other-work']);
  });
});

describe('a standard to yolo switch closes the open question', () => {
  it('the tick closes it with the default as mission:auto and releases the parked item', async () => {
    const w = world('yolo', { itemOf: async () => 'item-a', allowYolo: false });
    w.addAdopted('item-a');
    await w.runner.tick();
    const asked = await w.decider.answer(w.call('terminal', { command: 'rm -rf build' }), 'danger');
    expect(asked.verdict).toBe('asked');
    expect(w.questions.open('m1')).toHaveLength(1);
    expect(w.h.store.listBacklog('m1', 'parked').map((i) => i.id)).toEqual(['item-a']);

    w.constitution.now = OPEN_CONSTITUTION;
    await w.runner.tick();

    expect(w.questions.open('m1')).toEqual([]);
    expect(w.h.mission().state).toBe('active');
    const closing = w.h.store.listEvents('m1').find((e) => e.payloadJson.includes('auto_closed'));
    expect(closing?.actor).toBe('mission:auto');
    // The default is the approving option, so the item goes back to work.
    expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
    // A closing by default never arms an approval for the refused call.
    const asked1 = w.h.store.listEvents('m1').find((e) => e.kind === 'question');
    const key = JSON.parse(asked1?.payloadJson ?? '{}').key as string;
    const call = {
      tool: 'terminal',
      argsSha: argsShaOf('terminal', { command: 'rm -rf build' }),
      itemId: 'item-a',
    };
    expect(w.questions.takeApproval('m1', key, call)).toBe(false);
  });
});
