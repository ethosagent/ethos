import type { MissionActor, ToolResult } from '@ethosagent/types';

/** The refusal every mission tool gives for a bad argument; `field` names the argument. */
export const inputInvalid = (
  error: string,
  field: string,
): Extract<ToolResult, { code: 'input_invalid' }> => ({
  ok: false,
  code: 'input_invalid',
  error,
  field,
});

/** The ledger actor of a mission's own tool call. */
export const missionActor = (missionId: string): MissionActor =>
  `mission:${missionId}` as MissionActor;

/** Parsed JSON from the store (a recipe, an action row) as a record; anything else is `{}`. */
export const asRecord = (v: unknown): Record<string, unknown> =>
  (v !== null && typeof v === 'object' ? v : {}) as Record<string, unknown>;
