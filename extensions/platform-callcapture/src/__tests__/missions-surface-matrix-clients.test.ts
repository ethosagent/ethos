import { describe, expect, it, vi } from 'vitest';
import { type AddressedMissionPort, createAddressedMissionAnswers } from '../mission-yes-no';

// Surface-table row "Voice, meeting, call capture" (P5), call-capture half. Enforcer:
// `createAddressedMissionAnswers` (extensions/platform-callcapture/src/mission-yes-no.ts).

function harness(
  open: { id: string; yes: number; no: number } | null = { id: 'q1', yes: 0, no: 1 },
) {
  const answer = vi.fn<AddressedMissionPort['answer']>(async () => ({ ok: true }));
  const openYesNo = vi.fn<AddressedMissionPort['openYesNo']>(async () => open);
  const a = createAddressedMissionAnswers({ port: { openYesNo, answer } });
  return { a, answer, openYesNo };
}

describe('call capture owner yes/no (surface matrix, clients)', () => {
  it('"ethos no" on the mic stream answers the no option', async () => {
    const h = harness();
    expect(await h.a.answer('you', 'Ethos, no')).toEqual({ kind: 'answered', answer: 'no' });
    expect(h.answer).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 1,
      actor: 'owner:callcapture:you',
    });
  });

  it.each(['Ethos, yes.', 'ethos approve', 'ethos yeah'])(
    'the owner mic saying %j never approves: the port is untouched',
    async (said) => {
      const h = harness();
      expect(await h.a.answer('you', said)).toEqual({
        kind: 'refused',
        reason: 'approve_on_owner_surface',
      });
      expect(h.openYesNo).not.toHaveBeenCalled();
      expect(h.answer).not.toHaveBeenCalled();
    },
  );

  it('the other participant saying "ethos yes" is refused', async () => {
    const h = harness();
    expect(await h.a.answer('other', 'ethos yes')).toEqual({
      kind: 'refused',
      reason: 'not_owner',
    });
    expect(h.openYesNo).not.toHaveBeenCalled();
    expect(h.answer).not.toHaveBeenCalled();
  });

  it('an unaddressed yes from the owner is ignored', async () => {
    const h = harness();
    expect(await h.a.answer('you', 'yes')).toEqual({ kind: 'ignored' });
    expect(h.answer).not.toHaveBeenCalled();
  });
});
