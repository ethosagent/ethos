// Owner yes/no answers to a mission question during a captured call (missions task 5.5, surface
// table row "Voice, meeting, call capture"). The owner says "<callName> yes" or "<callName> no".
// It never starts, edits or widens a mission: the only write is `AddressedMissionPort.answer`.
//
// LAYERING: no import of mission-runner or wiring. Wiring binds `openYesNo` to
// `MissionsRuntime.openQuestions` (the `approve: true` option as `yes`, a declining one as `no`; null
// when a question has no such pair) and `answer` to `MissionsRuntime.answerQuestion`.
//
// OWNER CHECK: the existing identity is the capture stream label (`Speaker` in
// `transcript-session.ts`, decision 7): `you` is the local mic, `other` is the tap of the remote
// side. Only `you` counts, checked before the port is touched. LIMITATION: speaker audio leaking
// into the mic can be labelled `you`; the address word and the open-question requirement narrow
// that, they do not remove it. An unaddressed "yes" is ignored. Enforcer:
// `createAddressedMissionAnswers`; tests: `__tests__/missions-surface-matrix-clients.test.ts`.
//
// NO APPROVAL BY VOICE HERE: an addressed "yes" is refused (`approve_on_owner_surface`) and never
// reaches the port; only a "no" does (a decline is always safe). Why: remote audio bleeds into the
// local mic and gets labelled `you`, and nothing binds the words to a question the owner was shown.
// Approve on the web, in the terminal or on an owner card. Pinned by
// `__tests__/missions-surface-matrix-clients.test.ts` ("never approves: the port is untouched").

import type { Speaker } from './transcript-session';

export type AddressedOwnerActor = `owner:callcapture:${string}`;

export interface AddressedMissionQuestion {
  id: string;
  yes: number;
  no: number;
}

export interface AddressedMissionPort {
  openYesNo(): Promise<AddressedMissionQuestion | null>;
  answer(input: {
    questionId: string;
    option: number;
    actor: AddressedOwnerActor;
  }): Promise<{ ok: true; label?: string } | { ok: false; code: string }>;
}

export interface AddressedMissionAnswersDeps {
  port: AddressedMissionPort;
  /** The word that addresses the agent. Default `ethos`. */
  callName?: string;
}

export type AddressedAnswerResult =
  | { kind: 'answered'; answer: 'no'; label?: string }
  | { kind: 'refused'; reason: 'not_owner' | 'approve_on_owner_surface' }
  | { kind: 'ignored' }
  | { kind: 'no_question' }
  | { kind: 'failed'; code: string };

const YES = new Set(['yes', 'yeah', 'yep', 'approve']);
const NO = new Set(['no', 'nope', 'reject']);

function words(utterance: string): string[] {
  return utterance
    .toLowerCase()
    .replaceAll(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w !== '');
}

export function createAddressedMissionAnswers(deps: AddressedMissionAnswersDeps): {
  answer(speaker: Speaker, utterance: string): Promise<AddressedAnswerResult>;
} {
  const call = (deps.callName ?? 'ethos').toLowerCase();
  return {
    async answer(speaker, utterance) {
      if (speaker !== 'you') return { kind: 'refused', reason: 'not_owner' };
      const w = words(utterance);
      const [addressed, word] = w;
      if (w.length !== 2 || addressed !== call || word === undefined) return { kind: 'ignored' };
      const said = YES.has(word) ? 'yes' : NO.has(word) ? 'no' : null;
      if (said === null) return { kind: 'ignored' };
      if (said === 'yes') return { kind: 'refused', reason: 'approve_on_owner_surface' };
      const q = await deps.port.openYesNo();
      if (q === null) return { kind: 'no_question' };
      const r = await deps.port.answer({
        questionId: q.id,
        option: q.no,
        actor: 'owner:callcapture:you',
      });
      if (!r.ok) return { kind: 'failed', code: r.code };
      return {
        kind: 'answered',
        answer: said,
        ...(r.label !== undefined ? { label: r.label } : {}),
      };
    },
  };
}
