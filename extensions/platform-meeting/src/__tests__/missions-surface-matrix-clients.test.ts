import { describe, expect, it, vi } from 'vitest';
import { type AddressedMissionPort, createAddressedMissionAnswers } from '../mission-yes-no';

// Surface-table row "Voice, meeting, call capture" (P5), meeting half. Enforcer:
// `createAddressedMissionAnswers` (extensions/platform-meeting/src/mission-yes-no.ts).

function harness(
  open: { id: string; yes: number; no: number } | null = { id: 'q1', yes: 0, no: 1 },
) {
  const answer = vi.fn<AddressedMissionPort['answer']>(async () => ({ ok: true }));
  const openYesNo = vi.fn<AddressedMissionPort['openYesNo']>(async () => open);
  const a = createAddressedMissionAnswers({
    port: { openYesNo, answer },
    isOwnerSpeaker: (s) => s === 'Mitesh',
  });
  return { a, answer, openYesNo };
}

describe('meeting owner yes/no (surface matrix, clients)', () => {
  it('the owner saying "ethos, no" answers the decline option', async () => {
    const h = harness();
    expect(await h.a.answer('Mitesh', 'Ethos, no.')).toEqual({ kind: 'answered', answer: 'no' });
    expect(h.answer).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 1,
      actor: 'owner:meeting:Mitesh',
    });
  });

  it.each(['Ethos, yes.', 'ethos approve', 'ethos yeah'])(
    'the owner saying %j never approves: the port is untouched',
    async (said) => {
      const h = harness();
      expect(await h.a.answer('Mitesh', said)).toEqual({
        kind: 'refused',
        reason: 'approve_on_owner_surface',
      });
      expect(h.openYesNo).not.toHaveBeenCalled();
      expect(h.answer).not.toHaveBeenCalled();
    },
  );

  it('a non-owner "ethos yes" is refused and the port is untouched', async () => {
    const h = harness();
    expect(await h.a.answer('Guest', 'ethos yes')).toEqual({
      kind: 'refused',
      reason: 'not_owner',
    });
    expect(h.openYesNo).not.toHaveBeenCalled();
    expect(h.answer).not.toHaveBeenCalled();
  });

  it('an unaddressed yes from the owner is ignored', async () => {
    const h = harness();
    expect(await h.a.answer('Mitesh', 'yes')).toEqual({ kind: 'ignored' });
    expect(h.answer).not.toHaveBeenCalled();
  });

  it('answers nothing when no question is open', async () => {
    const h = harness(null);
    expect(await h.a.answer('Mitesh', 'ethos no')).toEqual({ kind: 'no_question' });
    expect(h.answer).not.toHaveBeenCalled();
  });
});
