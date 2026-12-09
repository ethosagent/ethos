// Mission card button taps. The adapter parses the raw `block_actions` payload with
// `parseMissionAction` and hands the result to the host's mission wiring, which owns the owner
// check and the decision (apps/ethos/src/lib/mission-wiring.ts `createMissionTapHandler`). The
// adapter registers it as `onMissionAction` (./buttons.ts, pinned by ../__tests__/mission-adapter.test.ts)
// and enforces nothing: a tap with no handler is a no-op.
//
// Limitations: a card's buttons are not edited after an answer (a replayed tap is safe: the host
// answers `already_answered`); with several Slack workspaces the host compares the tapper to ONE
// `channel_filter.slack.ownerUserId` per platform, the same rule the initiative buttons use.
//
// The payload codec is one definition in `@ethosagent/types` (mission-card.ts), re-exported here.

import {
  MAX_OPTIONS,
  MISSION_ACTION_PREFIX,
  type MissionCardAction,
  parseMissionAction,
} from '@ethosagent/types';

export { MAX_OPTIONS, MISSION_ACTION_PREFIX, type MissionCardAction, parseMissionAction };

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
