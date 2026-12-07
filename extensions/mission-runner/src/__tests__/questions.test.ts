// Task 2.6a: `MissionDecisionService` (extensions/mission-runner/src/tell/questions.ts). A question
// parks ONE item, the owner answers or skips, YOLO turns a question into an FYI with the default
// applied, and the owner's later override reverts through the ledger.

import { MISSION_ASKED_PREFIX, type MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { QuestionDelivery } from '../tell/questions';
import { renderMissionStatus } from '../tell/status';
import { world } from './question-fixtures';

const OWNER: MissionActor = 'web:admin';

const TERMINAL = { command: 'rm -rf build' };

async function started(itemOf: string) {
  const w = world('standard', { itemOf: async () => itemOf });
  w.addAdopted('item-a');
  w.addAdopted('item-b');
  await w.runner.tick();
  return w;
}

describe('a question parks one goal and others continue', () => {
  it('parks only the asked item; the other item and a new item keep going', async () => {
    const w = await started('item-a');
    const verdict = await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    expect(verdict.verdict).toBe('asked');
    expect(w.h.store.listBacklog('m1', 'parked').map((i) => i.id)).toEqual(['item-a']);
    expect(w.h.store.listBacklog('m1', 'in_goal').map((i) => i.id)).toEqual(['item-b']);
    w.addAdopted('item-c');
    await w.runner.tick();
    expect(w.goals.calls.map((c) => c.backlogItemId)).toContain('item-c');
    expect(w.h.store.listBacklog('m1', 'parked').map((i) => i.id)).toEqual(['item-a']);
  });

  it('the same call asked again is the same question', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    expect(w.questions.open('m1')).toHaveLength(1);
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'question')).toHaveLength(1);
  });

  it('the waiting sentence names the parked item and says the rest continues', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    const [q] = w.questions.open('m1');
    expect(q?.parkedItem).toBe('item-a');
    const status = renderMissionStatus({
      mission: w.h.mission(),
      personality: { name: 'Ada' },
      waitingOn: q?.parkedItem,
    });
    expect(status.sentence).toBe(
      'Ada is waiting on you: item-a. This stays parked until you answer. The rest continues.',
    );
    expect(status.verb).toBe('Answer');
  });

  it('the refusal text says the owner has been asked', async () => {
    const w = await started('item-a');
    const v = await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    expect(v).toMatchObject({ verdict: 'asked' });
    if (v.verdict === 'asked') {
      expect(v.why).toMatch(/^the owner has been asked: .*waiting for their answer/);
      expect(v.why.startsWith(MISSION_ASKED_PREFIX)).toBe(true);
    }
  });

  it('an out-of-grant call is still a bare refusal, never a question', async () => {
    const w = await started('item-a');
    const v = await w.decider.answer(w.call('pr_open', { repo: 'other/x' }), 'danger');
    expect(v.verdict).toBe('refuse');
    expect(w.questions.open('m1')).toEqual([]);
  });
});

describe('the owner answers', () => {
  it('approving resumes the item and allows the retried call exactly once', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    const [q] = w.questions.open('m1');
    const r = await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER });
    expect(r).toMatchObject({ ok: true, kind: 'answered' });
    expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
    expect(w.h.store.listBacklog('m1', 'adopted').map((i) => i.id)).toEqual(['item-a']);
    expect((await w.decider.answer(w.call('terminal', TERMINAL), 'force push')).verdict).toBe(
      'allow',
    );
    // One-shot: the next identical ask is a new question.
    expect((await w.decider.answer(w.call('terminal', TERMINAL), 'force push')).verdict).toBe(
      'asked',
    );
  });

  it('skipping closes the question, allows nothing and fails the item with an FYI', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    const [q] = w.questions.open('m1');
    const r = await w.questions.decide({ questionId: q?.id ?? '', option: 'skip', actor: OWNER });
    expect(r).toMatchObject({ ok: true, kind: 'skipped' });
    expect(w.questions.open('m1')).toEqual([]);
    expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
    expect(w.h.store.listBacklog('m1', 'failed').map((i) => i.id)).toEqual(['item-a']);
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('item-a');
  });

  it('declining fails the item with an FYI and allows nothing', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    const [q] = w.questions.open('m1');
    await w.questions.decide({ questionId: q?.id ?? '', option: 1, actor: OWNER });
    expect(w.h.store.listBacklog('m1', 'failed').map((i) => i.id)).toEqual(['item-a']);
    expect((await w.decider.answer(w.call('terminal', TERMINAL), 'force push')).verdict).toBe(
      'asked',
    );
    expect(w.questions.recentFyis('m1')[0]).toMatchObject({ decided: 'Dropped', options: [] });
  });

  it('a question is answered once', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    const id = w.questions.open('m1')[0]?.id ?? '';
    await w.questions.decide({ questionId: id, option: 1, actor: OWNER });
    expect(await w.questions.decide({ questionId: id, option: 0, actor: OWNER })).toEqual({
      ok: false,
      code: 'already_answered',
    });
  });
});

describe('non-owner tap refused', () => {
  it('a non-owner actor changes nothing: the question stays open and the item parked', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    const id = w.questions.open('m1')[0]?.id ?? '';
    for (const actor of ['mission:m1', 'mission:auto', 'system', 'reviewer'] as MissionActor[]) {
      expect(await w.questions.decide({ questionId: id, option: 0, actor })).toEqual({
        ok: false,
        code: 'owner_required',
      });
    }
    expect(w.questions.open('m1')).toHaveLength(1);
    expect(w.h.store.listBacklog('m1', 'parked').map((i) => i.id)).toEqual(['item-a']);
    expect(await w.questions.takeApproval('m1', 'x')).toBe(false);
  });

  it('records the refusal as an audit row', async () => {
    const w = await started('item-a');
    await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    const id = w.questions.open('m1')[0]?.id ?? '';
    w.questions.recordRefusedTap({ questionId: id, platform: 'slack', userId: 'U999' });
    const row = w.h.store
      .listEvents('m1')
      .find((e) => e.kind === 'decision' && e.payloadJson.includes('non_owner_tap_refused'));
    expect(row?.actor).toBe('system');
    expect(row?.parentId).toBe(id);
  });
});

describe('under YOLO a question becomes an FYI and the default is applied and logged', () => {
  it('applies the recommended option as mission:auto and parks nothing', async () => {
    const w = world('yolo');
    w.addAdopted('item-a');
    await w.runner.tick();
    const r = await w.questions.ask({
      missionId: 'm1',
      text: 'Merge the cleanup branch?',
      options: [{ label: 'Merge', approve: true }, { label: 'Leave it' }],
      recommended: 0,
      itemId: 'item-a',
      parkedItem: 'item-a',
    });
    expect(r).toMatchObject({ kind: 'fyi', applied: 0, label: 'Merge' });
    expect(w.questions.open('m1')).toEqual([]);
    expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
    const events = w.h.store.listEvents('m1');
    const fyi = events.find((e) => e.kind === 'fyi' && e.actor === 'mission:auto');
    const decision = events.find(
      (e) => e.kind === 'decision' && e.actor === 'mission:auto' && e.parentId === fyi?.id,
    );
    expect(fyi).toBeDefined();
    expect(JSON.parse(decision?.payloadJson ?? '{}')).toMatchObject({
      code: 'default_applied',
      option: 0,
      label: 'Merge',
    });
  });

  it('a standard call the owner would be asked is allowed and logged under YOLO', async () => {
    const w = world('yolo');
    const v = await w.decider.answer(w.call('terminal', TERMINAL), 'force push');
    expect(v.verdict).toBe('allow');
    expect(w.questions.open('m1')).toEqual([]);
  });
});

describe("the owner's later override reverts through the ledger", () => {
  it('undoes the default action first, then applies the chosen option', async () => {
    const undone: Array<[string, string]> = [];
    const w = world('yolo', {
      undo: async (id, actor) => {
        undone.push([id, actor]);
        return { ok: true };
      },
    });
    const r = await w.questions.ask({
      missionId: 'm1',
      text: 'Close PR #12?',
      options: [{ label: 'Close it', approve: true }, { label: 'Keep it open' }],
      recommended: 0,
      undoActionId: 'act-1',
    });
    expect(r.kind).toBe('fyi');
    const fyiId = r.kind === 'fyi' ? r.fyiId : '';
    const o = await w.questions.decide({ questionId: fyiId, option: 1, actor: OWNER });
    expect(o).toMatchObject({ ok: true, kind: 'overridden', undone: 'act-1' });
    expect(undone).toEqual([['act-1', OWNER]]);
    const row = w.h.store
      .listEvents('m1')
      .find((e) => e.kind === 'decision' && e.parentId === fyiId && e.actor === OWNER);
    expect(JSON.parse(row?.payloadJson ?? '{}')).toMatchObject({
      code: 'override',
      option: 1,
      label: 'Keep it open',
      undone_action_id: 'act-1',
    });
    expect(await w.questions.decide({ questionId: fyiId, option: 0, actor: OWNER })).toEqual({
      ok: false,
      code: 'already_answered',
    });
  });

  it('a failed undo changes nothing and says why', async () => {
    const w = world('yolo', { undo: async () => ({ ok: false, code: 'not_reversible' }) });
    const r = await w.questions.ask({
      missionId: 'm1',
      text: 'Close PR #12?',
      options: [{ label: 'Close it', approve: true }, { label: 'Keep it open' }],
      recommended: 0,
      undoActionId: 'act-1',
    });
    const fyiId = r.kind === 'fyi' ? r.fyiId : '';
    expect(await w.questions.decide({ questionId: fyiId, option: 1, actor: OWNER })).toEqual({
      ok: false,
      code: 'undo_failed:not_reversible',
    });
    expect(
      w.h.store.listEvents('m1').filter((e) => e.kind === 'decision' && e.actor === OWNER),
    ).toEqual([]);
  });

  it('a non-owner cannot override', async () => {
    const w = world('yolo', { undo: async () => ({ ok: true }) });
    const r = await w.questions.ask({
      missionId: 'm1',
      text: 'x?',
      options: [{ label: 'a', approve: true }, { label: 'b' }],
      recommended: 0,
      undoActionId: 'act-1',
    });
    const fyiId = r.kind === 'fyi' ? r.fyiId : '';
    expect(await w.questions.decide({ questionId: fyiId, option: 1, actor: 'mission:m1' })).toEqual(
      {
        ok: false,
        code: 'owner_required',
      },
    );
  });
});

describe('delivery', () => {
  it('hands a question card to the delivery port with the buttons the codec encodes', async () => {
    const sent: QuestionDelivery[] = [];
    const w = world('standard', {
      deliver: async (_m, card) => {
        sent.push(card);
      },
    });
    const r = await w.questions.ask({
      missionId: 'm1',
      text: 'Start version v1?',
      options: [{ label: 'Start', approve: true }, { label: 'Not yet' }],
      recommended: 0,
    });
    expect(r.kind).toBe('asked');
    const id = r.kind === 'asked' ? r.questionId : '';
    expect(sent[0]).toMatchObject({
      kind: 'question',
      missionId: 'm1',
      questionId: id,
      options: [{ label: 'Start' }, { label: 'Not yet' }],
      recommended: 0,
    });
  });

  it('a delivery that throws leaves the question open and visible', async () => {
    const w = world('standard', {
      deliver: async () => {
        throw new Error('gateway down');
      },
    });
    await w.questions.ask({
      missionId: 'm1',
      text: 'Q?',
      options: [{ label: 'Yes', approve: true }],
    });
    expect(w.questions.open('m1')).toHaveLength(1);
  });
});
