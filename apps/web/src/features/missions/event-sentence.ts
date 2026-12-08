// One plain sentence per mission event, for the "last three changes" on the mission page.
// Known kinds are mapped; anything else gets a generic line. Pinned by
// `__tests__/event-sentence.test.ts`.

export interface EventLike {
  kind: string;
  actor: string;
  payloadJson: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `to` of a `state_changed` payload (`{ state: { from, to } }`), or null when it is not that shape. */
function stateTo(payloadJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.state)) return null;
  return typeof parsed.state.to === 'string' ? parsed.state.to : null;
}

const STATE_VERB: Readonly<Record<string, string>> = {
  active: 'started it',
  paused: 'paused it',
  stopped: 'stopped it',
  ended: 'ended it',
};

const KIND_SENTENCE: Readonly<Record<string, (who: string) => string>> = {
  suggestion: (who) => `${who} suggested an idea`,
  backlog_item: (who) => `${who} added an idea`,
  decision: (who) => `${who} made a decision`,
  question: (who) => `${who} asked you a question`,
  fyi: (who) => `${who} shared an update`,
  milestone: (who) => `${who} reached a milestone`,
  premortem: (who) => `${who} listed what could go wrong with the next version`,
  version_scoped: (who) => `${who} agreed what the next version covers`,
  version_locked: (who) => `${who} locked a version`,
  version_achieved: (who) => `${who} finished a version`,
  would_build: (who) => `${who} said what it would build`,
  would_ship: (who) => `${who} said what it would ship`,
  breaker: () => 'A safety limit was reached',
  report: () => 'Report sent',
  level_changed: (who) => `${who} changed how far it may go`,
  mode_changed: (who) => `${who} changed how it decides`,
  grant_changed: (who) => `${who} changed what it can reach`,
  network_exempt: (who) => `${who} used a local port you allowed`,
  tool_blocked: (who) => `${who} was stopped from an action`,
};

/** "You" for the owner's surfaces, the personality for its own events, else a neutral name. */
function whoOf(actor: string, personalityName: string): string {
  if (actor.startsWith('mission:')) return personalityName;
  if (actor === 'cli' || actor === 'web:admin' || actor.startsWith('owner:')) return 'You';
  if (actor === 'reviewer') return 'The reviewer';
  return 'Ethos';
}

/** True when the payload is a JSON object with a non-empty string `text`. */
function hasText(payloadJson: string): boolean {
  try {
    const p: unknown = JSON.parse(payloadJson);
    return isRecord(p) && typeof p.text === 'string' && p.text !== '';
  } catch {
    return false;
  }
}

/** A `blocked` event: its own words and fix while open, "It is moving again" once cleared (`noteBlocked`). */
function blockedSentence(payloadJson: string): string {
  try {
    const p: unknown = JSON.parse(payloadJson);
    if (isRecord(p)) {
      if (p.cleared === true) return 'It is moving again';
      if (typeof p.sentence === 'string' && typeof p.fix === 'string') {
        return `${p.sentence} ${p.fix}`;
      }
    }
  } catch {
    // fall through to the generic line
  }
  return 'Something is stopping it';
}

/**
 * The sentence for an event, or null when it is not shown: an `fyi` with no text is an internal marker
 * (drift, discovery attempts). Pinned by `__tests__/event-sentence.test.ts`.
 */
export function eventSentence(e: EventLike, personalityName: string): string | null {
  if (e.kind === 'fyi' && !hasText(e.payloadJson)) return null;
  const who = whoOf(e.actor, personalityName);
  if (e.kind === 'state_changed') {
    const to = stateTo(e.payloadJson);
    const verb = to === null ? undefined : STATE_VERB[to];
    return `${who} ${verb ?? 'changed its state'}`;
  }
  if (e.kind === 'blocked') return blockedSentence(e.payloadJson);
  const make = KIND_SENTENCE[e.kind];
  return make ? make(who) : `${who} made a change`;
}
