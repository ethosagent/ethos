import type { MissionActor } from '@ethosagent/types';

/** Who is saving: the audit actor written on events. Owner-ness is derived from the id alone. */
export interface CharterActor {
  id: MissionActor;
}

/**
 * Actor ids that are owner identities: `owner:<platform>:<id>`, `web:admin` and `cli`. Everything
 * else (`mission:*`, `reviewer`, `system`, chat ids) is not an owner and cannot widen a charter,
 * confirm a reassign, change an owner-only field, or confirm a draft mission. Enforcers:
 * `isOwnerActor`, called by `MissionCharterService.save` and `MissionStateMachine.transition`.
 * Tests: `charter-widening-owner.test.ts`, `charter-review-fixes.test.ts`, `state-machine.test.ts`,
 * `state-machine-hardening.test.ts` (malformed owner ids).
 * Limitation until Task 1.9: this enforces the actor CLASS; that an actor id is genuine is
 * enforced by the calling surface (web admin session, terminal CLI, owner tap checked against the
 * channel owner; proposed `mission-wiring.test.ts`). A caller that lies about the id is not caught here.
 */
export const WIDENING_REQUIRES_OWNER: readonly string[] = ['owner:*', 'web:admin', 'cli'];

/** `owner:<platform>:<id>` with both parts non-empty and free of `:` and whitespace, or `web:admin` / `cli` exactly. */
const OWNER_ID = /^(?:owner:[^:\s]+:[^:\s]+|web:admin|cli)$/;

export function isOwnerActor(actor: CharterActor): boolean {
  // `RegExp.test` coerces its argument, so `['cli']` would pass: only a real string can be an owner.
  return typeof actor.id === 'string' && OWNER_ID.test(actor.id);
}
