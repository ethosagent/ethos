import { describe, expect, it, vi } from 'vitest';
import {
  createSpokenMissionAnswers,
  type SpokenMissionPort,
  type SpokenMissionQuestion,
} from '../mission-yes-no';

// Surface-table row "Voice, meeting, call capture" (P5), voice half: a spoken question is read and
// answered yes or no only when the speaker is the owner. Enforcer: `createSpokenMissionAnswers`
// (extensions/platform-voice/src/mission-yes-no.ts). Layering: this package sees only the local
// `SpokenMissionPort`; wiring binds it to `MissionsRuntime.answerQuestion`.

const QUESTION: SpokenMissionQuestion = { id: 'q1', text: 'Merge the docs PR?', yes: 0, no: 1 };
const OWNER = 'owner-leg';

function harness(open: SpokenMissionQuestion | null = QUESTION) {
  const answer = vi.fn<SpokenMissionPort['answer']>(async () => ({ ok: true, label: 'Yes' }));
  const openYesNo = vi.fn<SpokenMissionPort['openYesNo']>(async () => open);
  const isOwnerSpeaker = vi.fn((id: string) => id === OWNER);
  const spoken = createSpokenMissionAnswers({ port: { openYesNo, answer }, isOwnerSpeaker });
  return { spoken, answer, openYesNo, isOwnerSpeaker };
}

describe('voice owner yes/no (surface matrix, clients)', () => {
  it('the owner hears the question and a yes answers it as owner:voice:<id>', async () => {
    const h = harness();
    const read = await h.spoken.read(OWNER);
    expect(read).toEqual({
      kind: 'question',
      speech: expect.stringContaining('Merge the docs PR?'),
    });
    const r = await h.spoken.answer(OWNER, 'Yes.');
    expect(r).toEqual({ kind: 'answered', answer: 'yes', label: 'Yes' });
    expect(h.answer).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 0,
      actor: 'owner:voice:owner-leg',
    });
  });

  it('a no picks the no option', async () => {
    const h = harness();
    await h.spoken.read(OWNER);
    const r = await h.spoken.answer(OWNER, 'nope');
    expect(r.kind).toBe('answered');
    expect(h.answer).toHaveBeenCalledWith(expect.objectContaining({ option: 1 }));
  });

  it('a non-owner yes is refused and nothing is answered', async () => {
    const h = harness();
    await h.spoken.read(OWNER);
    const r = await h.spoken.answer('stranger', 'yes');
    expect(r).toEqual({ kind: 'refused', reason: 'not_owner' });
    expect(h.answer).not.toHaveBeenCalled();
  });

  it('a non-owner is not read the question and the port is never asked', async () => {
    const h = harness();
    const r = await h.spoken.read('stranger');
    expect(r).toEqual({ kind: 'refused', reason: 'not_owner' });
    expect(h.openYesNo).not.toHaveBeenCalled();
  });

  it('a yes with no question read first answers nothing', async () => {
    const h = harness();
    const r = await h.spoken.answer(OWNER, 'yes');
    expect(r).toEqual({ kind: 'not_asked' });
    expect(h.answer).not.toHaveBeenCalled();
  });

  it('a yes more than 60s after the question was heard is expired and answers nothing', async () => {
    let t = 1_000_000;
    const h = harness();
    const spoken = createSpokenMissionAnswers({
      port: { openYesNo: h.openYesNo, answer: h.answer },
      isOwnerSpeaker: () => true,
      now: () => t,
    });
    await spoken.read(OWNER);
    t += 60_001;
    expect(await spoken.answer(OWNER, 'yes')).toEqual({ kind: 'expired' });
    expect(h.answer).not.toHaveBeenCalled();
    // Expired is spent: a later yes has nothing to answer.
    expect(await spoken.answer(OWNER, 'yes')).toEqual({ kind: 'not_asked' });
  });

  it('a yes inside 60s still answers', async () => {
    let t = 1_000_000;
    const h = harness();
    const spoken = createSpokenMissionAnswers({
      port: { openYesNo: h.openYesNo, answer: h.answer },
      isOwnerSpeaker: () => true,
      now: () => t,
    });
    await spoken.read(OWNER);
    t += 59_999;
    expect((await spoken.answer(OWNER, 'yes')).kind).toBe('answered');
  });

  it('a hedged reply is unclear and answers nothing', async () => {
    const h = harness();
    await h.spoken.read(OWNER);
    const r = await h.spoken.answer(OWNER, 'yes but hold on a second');
    expect(r).toEqual({ kind: 'unclear' });
    expect(h.answer).not.toHaveBeenCalled();
  });

  it('one read allows one answer', async () => {
    const h = harness();
    await h.spoken.read(OWNER);
    await h.spoken.answer(OWNER, 'yes');
    const again = await h.spoken.answer(OWNER, 'yes');
    expect(again).toEqual({ kind: 'not_asked' });
    expect(h.answer).toHaveBeenCalledTimes(1);
  });

  it('reads nothing when no yes/no question is open', async () => {
    const h = harness(null);
    expect(await h.spoken.read(OWNER)).toEqual({ kind: 'none' });
  });

  it('a speaker id with a colon cannot forge another actor id', async () => {
    const h = harness();
    const spoken = createSpokenMissionAnswers({
      port: { openYesNo: h.openYesNo, answer: h.answer },
      isOwnerSpeaker: () => true,
    });
    await spoken.read('a:b c');
    await spoken.answer('a:b c', 'yes');
    const actor = h.answer.mock.calls[0]?.[0].actor ?? '';
    expect(actor.split(':')).toHaveLength(3);
    expect(actor).not.toMatch(/\s/);
  });
});
