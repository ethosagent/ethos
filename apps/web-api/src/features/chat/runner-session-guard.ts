import { EthosError } from '@ethosagent/types';
import { isMissionSessionKey, MISSION_SESSION_REFUSAL } from '@ethosagent/wiring';

/**
 * Runner-written turns are not conversations (`isMissionSessionKey`,
 * packages/core/src/chat-audience.ts; `goal:` keys are the goal runner's); a send would
 * interleave a person's text into a report or attempt. Pinned by
 * apps/web-api/src/__tests__/sessions-hide-mission.test.ts.
 */
export function assertConversationSession(sessionKey: string): void {
  if (isMissionSessionKey(sessionKey)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: MISSION_SESSION_REFUSAL,
      action: 'Start a new chat instead of sending into a mission report.',
    });
  }
  if (sessionKey.startsWith('goal:')) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'That session is a goal attempt written by the goal runner, not a conversation.',
      action: 'Start a new chat instead of sending into a goal attempt.',
    });
  }
}
