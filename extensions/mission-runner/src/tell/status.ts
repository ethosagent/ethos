import type { Mission } from '@ethosagent/types';

/**
 * The one primary button on a mission, as the verb the status table names ("How the user uses it"
 * in plan/phases/missions.md). `null` is a row with no button.
 */
export type MissionVerb =
  | 'New mission'
  | 'Start'
  | 'Review ideas'
  | 'Pause'
  | 'Answer'
  | 'Resume'
  | 'Open settings'
  | 'Review'
  | 'Undo last'
  | 'Pick a personality';

export interface MissionStatus {
  sentence: string;
  verb: MissionVerb | null;
}

/** What `renderMissionStatus` reads. Everything past `mission` and `personality` is optional context a surface may have. */
export interface MissionStatusInput {
  mission: Pick<
    Mission,
    | 'title'
    | 'state'
    | 'level'
    | 'pausedReason'
    | 'pausedReasonCode'
    | 'stopReason'
    | 'stopReasonCode'
    | 'personalityId'
  >;
  /** The personality's display name, or `null` when it is missing or disabled. */
  personality: { name: string } | null;
  /** `false` when the kill switch is off. */
  missionsEnabled?: boolean;
  /** An open question for the owner; the parked item is named. */
  waitingOn?: string;
  /** What stops the mission now and what to do about it (`openBlockedOf`); read from its `blocked` events. */
  blocked?: { sentence: string; fix: string };
  /** The day budget is spent; `resumesAt` is a local time the caller already formatted. */
  budgetSpent?: { resumesAt: string };
  /** A tripped circuit breaker: the action class and how many failures. */
  breaker?: { actionClass: string; failures: number };
  /** The latest effect, one sentence ("Close PR #12"), and the next planned step. */
  last?: string;
  next?: string;
}

/**
 * Why a pause reads the way it does, in words with no internal terms (the default sentence never
 * says level, grant, ledger or charter; `mission-status-copy.test.ts`).
 */
const PLAIN_PAUSE: Readonly<Record<string, string>> = {
  charter_invalid: 'the mission no longer checks out',
  charter_changed_outside_service: 'the mission was edited outside Ethos',
  charter_row_mismatch: 'the saved mission no longer matches its file',
  reassign_pending: 'moving it to another personality needs your confirm',
};

/** The sentence and the primary verb for the personality with no mission at all. */
export function renderNoMission(personality: { name: string }): MissionStatus {
  return { sentence: `${personality.name} has no mission.`, verb: 'New mission' };
}

/**
 * The status sentence and the one primary verb for a mission: the same string on every surface
 * (web, CLI, cards); no surface composes its own. Every row of the plan's status table is a branch
 * below, in the table's order of precedence: kill switch, a gone personality, then the state.
 * Enforcer of "no internal words on the default screen": this function; pinned by
 * `__tests__/mission-status-copy.test.ts`, which also fails if a sentence carries one.
 */
export function renderMissionStatus(input: MissionStatusInput): MissionStatus {
  const { mission: m, personality } = input;
  const title = m.title;
  const live = m.state === 'draft' || m.state === 'active' || m.state === 'paused';

  if (m.state === 'stopped') {
    return m.stopReasonCode === 'owner_stopped' || m.stopReasonCode === null
      ? { sentence: `You stopped ${title}.`, verb: null }
      : m.stopReasonCode === 'stop_condition'
        ? { sentence: `${title} reached its end.`, verb: null }
        : { sentence: `${title} was stopped.`, verb: null };
  }
  if (m.state === 'ended') return { sentence: `${title} reached its end.`, verb: null };
  if (live && input.missionsEnabled === false) {
    return { sentence: 'Missions are off.', verb: 'Open settings' };
  }
  if (live && personality === null) {
    return {
      sentence: `${m.personalityId} is gone. ${title} is paused.`,
      verb: 'Pick a personality',
    };
  }
  const name = personality?.name ?? m.personalityId;

  if (m.state === 'draft') {
    return { sentence: `${title} is a draft. ${name} has not started.`, verb: 'Start' };
  }
  if (m.state === 'paused') {
    switch (m.pausedReasonCode) {
      case 'yolo_not_allowed':
        return { sentence: 'Paused: decide-without-asking is off.', verb: 'Open settings' };
      case 'missions_disabled':
        return { sentence: 'Missions are off.', verb: 'Open settings' };
      case 'owner_paused':
      case null:
        return {
          sentence: `Paused by you: ${m.pausedReason ?? 'no reason given'}.`,
          verb: 'Resume',
        };
      default:
        return {
          sentence: `Paused: ${PLAIN_PAUSE[m.pausedReasonCode] ?? 'it needs a look'}.${
            input.blocked === undefined ? '' : ` ${input.blocked.sentence} ${input.blocked.fix}`
          }`,
          verb: 'Review',
        };
    }
  }
  // active
  if (input.waitingOn !== undefined) {
    return {
      sentence: `${name} is waiting on you: ${input.waitingOn}. This stays parked until you answer. The rest continues.`,
      verb: 'Answer',
    };
  }
  if (input.blocked !== undefined) {
    return { sentence: `${input.blocked.sentence} ${input.blocked.fix}`, verb: 'Review' };
  }
  if (input.breaker !== undefined) {
    return {
      sentence: `${input.breaker.actionClass} is paused after ${input.breaker.failures} failures. Everything else continues.`,
      verb: 'Undo last',
    };
  }
  if (input.budgetSpent !== undefined) {
    return {
      sentence: `${name} stopped for today. Continues ${input.budgetSpent.resumesAt}.`,
      verb: null,
    };
  }
  if (m.level === 0) {
    return { sentence: `${name} is planning ${title}. Nothing is shipped.`, verb: 'Review ideas' };
  }
  return {
    sentence: `${name} is building ${title}. Last: ${input.last ?? 'nothing yet'}. Next: ${input.next ?? 'choosing what to do'}.`,
    verb: 'Pause',
  };
}

/**
 * The level-4 clock sentence (D9, D17): at the top level in the Asks-you mode the next version does
 * not start on a hidden timer; the personality says when it will start and that the owner can stop
 * it, and the message IS the clock. `at` is shown in `timeZone`. Only the sentence exists: level 4 is
 * unavailable (`MAX_AVAILABLE_LEVEL`), so nothing sends it and nothing starts a version on silence.
 * Pinned by `__tests__/mission-question-sentences.test.ts` (which also bans the internal words).
 */
export function renderClockSentence(at: Date, timeZone: string): string {
  const when = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  }).format(at);
  return `I will start the next version ${when} unless you stop me.`;
}

/**
 * A message for the owner that says which mission it is about (U13: two missions on one personality
 * must not blur in chat). A body that already names the title is left alone; otherwise the title
 * leads it. Applied by `MissionReporter` to every report body before it is stored, so the local
 * delivery and an external send read the same. Pinned by `__tests__/mission-chat-title.test.ts`.
 */
export function nameMission(title: string, body: string): string {
  return body.includes(title) ? body : `${title}\n\n${body}`;
}
