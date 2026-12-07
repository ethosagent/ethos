// Owner yes/no answers to a mission question, by voice (missions task 5.5, surface table row
// "Voice, meeting, call capture"). A call can read one open question and take one yes or no from the
// owner. It never starts, edits or widens a mission: the only write is `SpokenMissionPort.answer`.
//
// LAYERING: this package must not import mission-runner or wiring. `SpokenMissionPort` is the
// whole seam; wiring binds `openYesNo` to `MissionsRuntime.openQuestions` (pick the option with
// `approve: true` as `yes` and a declining option as `no`; return null when a question has no such
// pair) and `answer` to `MissionsRuntime.answerQuestion` with the actor passed here.
//
// OWNER CHECK: PSTN caller ID is never an identity (`isAllowlistedCaller`, INB-001b), so this module
// has no identity of its own. The host supplies `isOwnerSpeaker` for a speaker it has authenticated
// (for example a browser talk session behind the owner's web login). The check runs before the port
// is touched or the words are parsed. Enforcer: `createSpokenMissionAnswers`. Tests:
// `__tests__/missions-surface-matrix-clients.test.ts` ("a non-owner yes is refused",
// "a non-owner is not read the question").
//
// A yes only answers the question this call just read, once (`heard`), and only within 60 s of the
// read (`heardAt`, `SPOKEN_ANSWER_WINDOW_MS`; later it is `expired`), so an unrelated "yes" in a
// conversation cannot approve something the owner never heard.
//
// ONE INSTANCE PER CALL OR SESSION: `heard` is held in the closure, so the host must create a fresh
// `createSpokenMissionAnswers` for each call/session and drop it at hangup; sharing one across calls
// would let a yes on one call answer a question read on another.

export type SpokenOwnerActor = `owner:voice:${string}`;

export interface SpokenMissionQuestion {
  id: string;
  text: string;
  /** Option index a yes picks. */
  yes: number;
  /** Option index a no picks. */
  no: number;
}

export interface SpokenMissionPort {
  /** The oldest open question that has a yes and a no, or null. */
  openYesNo(): Promise<SpokenMissionQuestion | null>;
  answer(input: {
    questionId: string;
    option: number;
    actor: SpokenOwnerActor;
  }): Promise<{ ok: true; label?: string } | { ok: false; code: string }>;
}

export interface SpokenMissionAnswersDeps {
  port: SpokenMissionPort;
  /** True only for a speaker the host has authenticated as the owner. */
  isOwnerSpeaker(speakerId: string): boolean | Promise<boolean>;
  /** Clock in ms, injectable for tests. Default `Date.now`. */
  now?: () => number;
}

/** A yes or no only answers a question heard this recently. Pinned by the "expired" test in `__tests__/missions-surface-matrix-clients.test.ts`. */
export const SPOKEN_ANSWER_WINDOW_MS = 60_000;

export type SpokenReadResult =
  | { kind: 'question'; speech: string }
  | { kind: 'none' }
  | { kind: 'refused'; reason: 'not_owner' };

export type SpokenAnswerResult =
  | { kind: 'answered'; answer: 'yes' | 'no'; label?: string }
  | { kind: 'refused'; reason: 'not_owner' }
  | { kind: 'not_asked' }
  | { kind: 'expired' }
  | { kind: 'unclear' }
  | { kind: 'failed'; code: string };

const YES = new Set(['yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'approve', 'go ahead']);
const NO = new Set(['no', 'nope', 'nah', 'reject', 'dont', 'do not', 'stop']);

/** The whole utterance must be a yes word or a no word; anything longer is `unclear`. */
function parseYesNo(utterance: string): 'yes' | 'no' | null {
  const words = utterance
    .toLowerCase()
    .replaceAll(/['’]/g, '')
    .replaceAll(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w !== '')
    .join(' ');
  if (YES.has(words)) return 'yes';
  if (NO.has(words)) return 'no';
  return null;
}

export function createSpokenMissionAnswers(deps: SpokenMissionAnswersDeps): {
  read(speakerId: string): Promise<SpokenReadResult>;
  answer(speakerId: string, utterance: string): Promise<SpokenAnswerResult>;
} {
  let heard: SpokenMissionQuestion | null = null;
  let heardAt = 0;
  const now = deps.now ?? Date.now;
  return {
    async read(speakerId) {
      if (!(await deps.isOwnerSpeaker(speakerId))) return { kind: 'refused', reason: 'not_owner' };
      const q = await deps.port.openYesNo();
      heard = q;
      heardAt = now();
      if (q === null) return { kind: 'none' };
      return { kind: 'question', speech: `${q.text} Say yes or no.` };
    },
    async answer(speakerId, utterance) {
      if (!(await deps.isOwnerSpeaker(speakerId))) return { kind: 'refused', reason: 'not_owner' };
      const q = heard;
      if (q === null) return { kind: 'not_asked' };
      if (now() - heardAt > SPOKEN_ANSWER_WINDOW_MS) {
        heard = null;
        return { kind: 'expired' };
      }
      const said = parseYesNo(utterance);
      if (said === null) return { kind: 'unclear' };
      heard = null;
      const r = await deps.port.answer({
        questionId: q.id,
        option: said === 'yes' ? q.yes : q.no,
        actor: `owner:voice:${encodeURIComponent(speakerId)}`,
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
