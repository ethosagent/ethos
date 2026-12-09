// Task 2.6a: the host side of the mission cards (apps/ethos/src/lib/mission-wiring.ts). WHO may tap
// (`channel_filter.<platform>.ownerUserId`) and WHAT a tap does (answer, skip, pause, undo).

import type { MissionActor, MissionCardAction } from '@ethosagent/types';
import { buildMissionCard } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import {
  cardOf,
  createMissionTapHandler,
  createQuestionCardSender,
  type MissionTapDeps,
  wireMissionAdapters,
} from '../lib/mission-wiring';

function setup(owner: string | undefined = 'U-owner') {
  const missions = {
    answerQuestion: vi.fn<MissionTapDeps['missions']['answerQuestion']>(async () => ({
      ok: true,
      kind: 'answered',
      label: 'Allow once',
    })),
    recordRefusedTap: vi.fn<MissionTapDeps['missions']['recordRefusedTap']>(async () => undefined),
    undoAction: vi.fn<MissionTapDeps['missions']['undoAction']>(async () => ({
      ok: true,
      action: { id: 'act2', class: 'undo', parentActionId: 'act1', state: 'done' },
    })),
    transition: vi.fn<MissionTapDeps['missions']['transition']>(async () => ({}) as never),
    open: vi.fn<MissionTapDeps['missions']['open']>(async () => viewOf('active')),
  };
  const handle = createMissionTapHandler({ missions, ownerTarget: () => owner });
  const said: string[] = [];
  const tap = (action: MissionCardAction, userId: string | undefined) =>
    handle('slack', { action, userId, say: async (t) => void said.push(t) });
  return { missions, tap, said };
}

/** A read view that knows one mission in `state` (undefined: no such mission). */
function viewOf(
  state: string | undefined,
): Awaited<ReturnType<MissionTapDeps['missions']['open']>> {
  return {
    view: { getMission: () => (state === undefined ? null : { state }) },
  } as never;
}

describe('non-owner tap refused', () => {
  it('a bystander on an answer card changes nothing, gets a short refusal and leaves an audit row', async () => {
    const s = setup();
    await s.tap({ verb: 'answer', target: 'q1', option: 0 }, 'U-bystander');
    expect(s.missions.answerQuestion).not.toHaveBeenCalled();
    expect(s.missions.recordRefusedTap).toHaveBeenCalledWith({
      questionId: 'q1',
      platform: 'slack',
      userId: 'U-bystander',
    });
    expect(s.said).toEqual(['Only the owner can decide this.']);
  });

  it('every verb is refused for a non-owner, an unknown tapper and a platform with no owner', async () => {
    for (const owner of ['U-owner', undefined]) {
      const s = setup(owner);
      for (const action of [
        { verb: 'answer', target: 'q1', option: 1 },
        { verb: 'skip', target: 'q1' },
        { verb: 'pause', target: 'm1' },
        { verb: 'undo', target: 'act1' },
      ] as MissionCardAction[]) {
        await s.tap(action, 'U-other');
        await s.tap(action, undefined);
      }
      expect(s.missions.answerQuestion).not.toHaveBeenCalled();
      expect(s.missions.transition).not.toHaveBeenCalled();
      expect(s.missions.undoAction).not.toHaveBeenCalled();
      expect(new Set(s.said)).toEqual(new Set(['Only the owner can decide this.']));
    }
  });

  it('a pause tap by a non-owner is audited against the mission', async () => {
    const s = setup();
    await s.tap({ verb: 'pause', target: 'm1' }, 'U-other');
    expect(s.missions.recordRefusedTap).toHaveBeenCalledWith({
      missionId: 'm1',
      platform: 'slack',
      userId: 'U-other',
    });
  });
});

describe('owner taps', () => {
  it('an answer is recorded as owner:<platform>:<user> with the option index', async () => {
    const s = setup();
    await s.tap({ verb: 'answer', target: 'q1', option: 1 }, 'U-owner');
    expect(s.missions.answerQuestion).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 1,
      actor: 'owner:slack:U-owner' as MissionActor,
    });
    expect(s.said).toEqual(['Got it: Allow once.']);
  });

  it('skip is an answer of "skip"', async () => {
    const s = setup();
    s.missions.answerQuestion.mockResolvedValueOnce({ ok: true, kind: 'skipped' });
    await s.tap({ verb: 'skip', target: 'q1' }, 'U-owner');
    expect(s.missions.answerQuestion.mock.calls[0]?.[0]).toMatchObject({ option: 'skip' });
    expect(s.said).toEqual(['Skipped.']);
  });

  it('a refused answer says why in plain words', async () => {
    const s = setup();
    s.missions.answerQuestion.mockResolvedValueOnce({ ok: false, code: 'already_answered' });
    await s.tap({ verb: 'answer', target: 'q1', option: 0 }, 'U-owner');
    expect(s.said).toEqual(['That was already answered.']);
  });

  it('pause moves the mission to paused as the owner', async () => {
    const s = setup();
    await s.tap({ verb: 'pause', target: 'm1' }, 'U-owner');
    expect(s.missions.transition).toHaveBeenCalledWith(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'paused from a card' } },
      'owner:slack:U-owner',
    );
    expect(s.said).toEqual(['Paused.']);
  });

  it('a second pause tap on a paused mission says so, without a transition', async () => {
    const s = setup();
    s.missions.open.mockResolvedValue(viewOf('paused'));
    await s.tap({ verb: 'pause', target: 'm1' }, 'U-owner');
    expect(s.missions.transition).not.toHaveBeenCalled();
    expect(s.said).toEqual(['Already paused.']);
  });

  it('a pause tap on an ended mission says it has ended', async () => {
    const s = setup();
    s.missions.open.mockResolvedValue(viewOf('ended'));
    await s.tap({ verb: 'pause', target: 'm1' }, 'U-owner');
    expect(s.missions.transition).not.toHaveBeenCalled();
    expect(s.said).toEqual(['That mission has ended.']);
  });

  it('a transition that still throws keeps the generic failure', async () => {
    const s = setup();
    s.missions.transition.mockRejectedValueOnce(new Error('illegal_transition'));
    await s.tap({ verb: 'pause', target: 'm1' }, 'U-owner');
    expect(s.said).toEqual(['That did not work. Open the mission in Ethos to finish it.']);
  });

  it('undo on a bare ledger row reverts it as the owner', async () => {
    const s = setup();
    s.missions.answerQuestion.mockResolvedValueOnce({ ok: false, code: 'question_not_found' });
    await s.tap({ verb: 'undo', target: 'act1' }, 'U-owner');
    expect(s.missions.undoAction).toHaveBeenCalledWith('act1', 'owner:slack:U-owner');
    expect(s.said).toEqual(['Undone.']);
  });

  it('a refused ledger undo says why in a plain sentence, for each ledger code', async () => {
    const s = setup();
    const cases: Array<[string, RegExp]> = [
      ['not_reversible', /cannot be undone/],
      ['no_undo_port', /cannot be undone/],
      ['already_undone', /already undone/],
      ['not_found', /does not exist/],
    ];
    for (const [code] of cases) {
      s.missions.answerQuestion.mockResolvedValueOnce({ ok: false, code: 'question_not_found' });
      s.missions.undoAction.mockResolvedValueOnce({ ok: false, code });
      await s.tap({ verb: 'undo', target: 'act1' }, 'U-owner');
    }
    cases.forEach(([, re], i) => {
      expect(s.said[i]).toMatch(re);
    });
  });

  it('a non-owner Undo tap on an action card changes nothing', async () => {
    const s = setup();
    await s.tap({ verb: 'undo', target: 'act1' }, 'U-bystander');
    expect(s.missions.undoAction).not.toHaveBeenCalled();
    expect(s.missions.answerQuestion).not.toHaveBeenCalled();
    expect(s.said).toEqual(['Only the owner can decide this.']);
  });

  it('an action card (no FYI id) puts the ledger id on its Undo button', () => {
    const card = cardOf({
      kind: 'fyi',
      missionId: 'm1',
      title: 'T',
      text: 'x',
      decided: 'Opened a pull request',
      undoActionId: 'act9',
      fyiId: 'fyi9',
    });
    expect(card.buttons.map((b) => b.actionId)).toContain('msn:undo:fyi9');
    const bare = buildMissionCard({
      kind: 'fyi',
      missionId: 'm1',
      title: 'T',
      text: 'x',
      decided: 'Opened a pull request',
      undoActionId: 'act9',
    });
    expect(bare.buttons.map((b) => b.actionId)).toContain('msn:undo:act9');
  });

  it('undo on an FYI card answers the FYI, so the override row is written', async () => {
    const s = setup();
    await s.tap({ verb: 'undo', target: 'fyi1' }, 'U-owner');
    expect(s.missions.answerQuestion).toHaveBeenCalledWith({
      questionId: 'fyi1',
      option: 'undo',
      actor: 'owner:slack:U-owner',
    });
    expect(s.missions.undoAction).not.toHaveBeenCalled();
  });

  it('an empty owner id is no owner, even for an empty tapper id', async () => {
    const s = setup('');
    await s.tap({ verb: 'answer', target: 'q1', option: 0 }, '');
    expect(s.missions.answerQuestion).not.toHaveBeenCalled();
    expect(s.said).toEqual(['Only the owner can decide this.']);
  });

  it('the FYI card keeps the FYI id on its Undo button', () => {
    const card = cardOf({
      kind: 'fyi',
      missionId: 'm1',
      title: 'T',
      text: 'x',
      decided: 'Close it',
      undoActionId: 'act1',
      fyiId: 'fyi1',
    });
    expect(card.buttons.map((b) => b.actionId)).toContain('msn:undo:fyi1');
  });

  it('a busy lock asks the owner to tap again, and a throw never escapes', async () => {
    const s = setup();
    s.missions.answerQuestion.mockResolvedValueOnce(null);
    await s.tap({ verb: 'answer', target: 'q1', option: 0 }, 'U-owner');
    s.missions.answerQuestion.mockResolvedValueOnce({ ok: false, code: 'question_not_found' });
    s.missions.undoAction.mockRejectedValueOnce(new Error('boom'));
    await s.tap({ verb: 'undo', target: 'act1' }, 'U-owner');
    expect(s.said[0]).toMatch(/busy/);
    expect(s.said[1]).toMatch(/Open the mission in Ethos/);
  });
});

describe('adapters', () => {
  it('registers on adapters that expose onMissionAction and skips the rest', async () => {
    let registered: ((e: never) => unknown) | undefined;
    const capable = {
      id: 'slack:bot1',
      onMissionAction: (h: (e: never) => unknown) => {
        registered = h;
      },
    };
    const handler = vi.fn(async () => undefined);
    expect(wireMissionAdapters(handler, [capable, { id: 'discord:x' }])).toBe(1);
    await registered?.({
      action: { verb: 'pause', target: 'm1' },
      userId: 'U1',
      reply: async () => true,
    } as never);
    expect(handler).toHaveBeenCalledWith(
      'slack',
      expect.objectContaining({ action: { verb: 'pause', target: 'm1' }, userId: 'U1' }),
    );
  });
});

describe('question cards', () => {
  const delivery = {
    kind: 'question' as const,
    missionId: 'm1',
    title: 'Habit Coach',
    questionId: 'q1',
    text: 'May I run terminal?',
    options: [{ label: 'Allow once' }, { label: 'Do not allow' }],
    recommended: 0,
    parkedItem: 'Add a streak counter',
  };

  it('builds the shared card: answer buttons, skip and pause, ids from the one codec', () => {
    const card = cardOf(delivery);
    expect(card.buttons.map((b) => b.actionId)).toEqual([
      'msn:answer:q1:0',
      'msn:answer:q1:1',
      'msn:skip:q1',
      'msn:pause:m1',
    ]);
    expect(card.body.join(' ')).toContain('Add a streak counter');
  });

  it('sends through the gateway with the card, naming the bot when one serves the platform', async () => {
    const notify = vi.fn(async () => 'confirmed' as const);
    const send = createQuestionCardSender({
      notifyTrackedOutcome: notify,
      listAdapters: () => [{ id: 'slack:bot1' }],
    });
    const ok = await send({ platform: 'slack', chatId: 'D1' }, delivery, 'text');
    expect(ok).toBe(true);
    expect(notify).toHaveBeenCalledWith(
      { platform: 'slack', chatId: 'D1', botKey: 'bot1' },
      'text',
      { missionCard: expect.objectContaining({ kind: 'question', missionId: 'm1' }) },
    );
  });

  it('refuses rather than guess between two bots on one platform', async () => {
    const notify = vi.fn(async () => 'confirmed' as const);
    const send = createQuestionCardSender({
      notifyTrackedOutcome: notify,
      listAdapters: () => [{ id: 'slack:a' }, { id: 'slack:b' }],
    });
    expect(await send({ platform: 'slack', chatId: 'D1' }, delivery, 't')).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});
