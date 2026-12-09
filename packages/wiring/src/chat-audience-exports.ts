// The chat-audience helpers apps need beside the loop (Law 5: apps reach core through wiring).
// Re-exported from `index.ts`; the mission session-key names are what the web and CLI read to keep
// a mission's own sessions out of chat lists.
export {
  INCOGNITO_MAX_AGE_MS,
  INCOGNITO_REFUSAL,
  incognitoSessionMetadata,
  isIncognitoSession,
  isMissionSessionKey,
  isSharedSession,
  laneKeyChatId,
  MISSION_SESSION_KEY_PREFIX,
  MISSION_SESSION_REFUSAL,
  type PrivateChatSet,
  privateChatSetFrom,
  targetAudience,
  turnWasShared,
} from '@ethosagent/core';
