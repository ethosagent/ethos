// Owner yes/no answers to a mission question heard in a meeting (missions task 5.5, surface table
// row "Voice, meeting, call capture"). The bot only transcribes, so it cannot read a question out;
// the owner sees it on another surface and says "<callName> yes" or "<callName> no" in the meeting.
// It never starts, edits or widens a mission: the only write is `AddressedMissionPort.answer`.
//
// LAYERING: no import of mission-runner or wiring. Wiring binds `openYesNo` to
// `MissionsRuntime.openQuestions` (the `approve: true` option as `yes`, a declining one as `no`; null
// when a question has no such pair) and `answer` to `MissionsRuntime.answerQuestion`.
//
// OWNER CHECK: a caption speaker is a display name anyone can set, so this module has no identity of
// its own; the host passes `isOwnerSpeaker` for the name it has tied to the owner. Absent a check
// nothing can be constructed, so no default admits anyone. The check runs before the port is touched.
// An unaddressed "yes" is ignored: people say yes to each other all meeting. Enforcer:
// `createAddressedMissionAnswers`; tests: `__tests__/missions-surface-matrix-clients.test.ts`.
//
// NO APPROVAL BY VOICE HERE: an addressed "yes" is refused (`approve_on_owner_surface`) and never
// reaches the port, only a "no" does (a decline is always safe). Why: a display name is spoofable
// (another participant can rename to the owner's name), remote audio can bleed into the local mic,
// and nothing binds the words to a question the owner was shown. Approve on the web, in the
// terminal or on an owner card. Pinned by `__tests__/missions-surface-matrix-clients.test.ts`
// ("never approves: the port is untouched").

export type AddressedOwnerActor = `owner:meeting:${string}`;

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
  isOwnerSpeaker(speaker: string): boolean | Promise<boolean>;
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
  answer(speaker: string, utterance: string): Promise<AddressedAnswerResult>;
} {
  const call = (deps.callName ?? 'ethos').toLowerCase();
  return {
    async answer(speaker, utterance) {
      if (!(await deps.isOwnerSpeaker(speaker))) return { kind: 'refused', reason: 'not_owner' };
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
        actor: `owner:meeting:${encodeURIComponent(speaker)}`,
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
