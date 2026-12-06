// Mission card button taps. The adapter parses the raw `block_actions` payload with
// `parseMissionAction` and hands the result to the host's mission wiring, which owns the owner
// check and the decision (Task 2.6a: apps/ethos/src/lib/mission-wiring.ts; not written yet, so a
// tap is wired to nothing today). The adapter enforces nothing: a tap with no handler is a no-op.
//
// The payload codec is a structural copy of `parseMissionAction` in
// extensions/gateway/src/mission-card.ts (adapters do not depend on the gateway). Both packages'
// `mission-card.test.ts` pin the same wire strings; that is what keeps the copies in step.

export const MISSION_ACTION_PREFIX = 'msn';
const TARGET = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_OPTIONS = 4;

export type MissionCardAction =
  | { verb: 'answer'; target: string; option: number }
  | { verb: 'skip'; target: string }
  | { verb: 'pause'; target: string }
  | { verb: 'undo'; target: string };

/** Null for anything that is not a well-formed payload; a malformed tap is dropped, never thrown. */
export function parseMissionAction(data: string): MissionCardAction | null {
  const p = data.split(':');
  if (p[0] !== MISSION_ACTION_PREFIX) return null;
  const [, verb, target, option] = p;
  if (target === undefined || !TARGET.test(target)) return null;
  if (verb === 'answer') {
    if (p.length !== 4 || option === undefined || !/^[0-9]$/.test(option)) return null;
    const n = Number(option);
    return n < MAX_OPTIONS ? { verb, target, option: n } : null;
  }
  if (p.length !== 3) return null;
  if (verb === 'skip' || verb === 'pause' || verb === 'undo') return { verb, target };
  return null;
}

export interface MissionActionEvent {
  action: MissionCardAction;
  /** Slack user id of whoever clicked. The wiring compares it to `channel_filter.slack.ownerUserId`. */
  userId: string;
  channelId: string;
  messageTs: string;
  /** Posts a message only the tapping user sees. Resolves true when it was posted. */
  reply: (text: string) => Promise<boolean>;
}

/** The raw fields the adapter pulls from a Bolt `block_actions`. */
export interface MissionActionPayload {
  actionId: string;
  userId: string;
  channelId: string;
  messageTs: string;
}

/** Null for a payload that is not a well-formed mission action or has no identifiable user. */
export function toMissionAction(
  p: MissionActionPayload,
  reply: (text: string) => Promise<boolean>,
): MissionActionEvent | null {
  const action = parseMissionAction(p.actionId);
  if (!action || !p.userId) return null;
  return { action, userId: p.userId, channelId: p.channelId, messageTs: p.messageTs, reply };
}
