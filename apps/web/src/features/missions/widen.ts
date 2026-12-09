import { type MissionCharterDiff, MissionWidenRefusalSchema } from '@ethosagent/web-contracts';

/**
 * The diff a `missions.charterSave` refusal carries when a save widens what the mission may do and
 * the owner has not confirmed (409 `widening_needs_confirmation`). Parsed with the contract's Zod
 * schema, never cast. `null` for any other error. Pinned by `__tests__/widen.test.ts`.
 */
export function widenRefusalDiff(err: unknown): MissionCharterDiff | null {
  if (!err || typeof err !== 'object') return null;
  const parsed = MissionWidenRefusalSchema.safeParse(Reflect.get(err, 'data'));
  return parsed.success ? parsed.data.diff : null;
}
