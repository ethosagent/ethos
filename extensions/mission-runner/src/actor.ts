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
 * That an actor id is genuine is enforced by the calling surface, not here: the CLI passes the
 * literal `cli` and has no flag that names an actor (`apps/ethos/src/commands/missions.ts`,
 * `missions-cli.test.ts` "moves the mission as actor \"cli\""); the web passes `web:admin` from the
 * constant `WEB_ADMIN_ACTOR` (`apps/web-api/src/services/missions.service.ts`), only for the owner
 * cookie session (`requireAdminSession` in `apps/web-api/src/rpc/missions.ts`; a bearer key is 403)
 * or, for the nine scoped methods, an API key that passed `SCOPE_MAP.missions`
 * (`apps/web-api/src/middleware/dual-auth.ts`) and `requireOwnerOrScopedKey` in the same rpc file
 * (such a key's answer carries `via.keyId` and cannot approve a `web_only` question),
 * and no input schema has an `actor` key (`packages/web-contracts/src/schema/missions.ts`, strict),
 * pinned by `missions-rpc.test.ts` "an actor in the body is refused".
 * An agent-started CLI is kept from minting `cli` for owner-only writes by `agentShellGuard`
 * (`apps/ethos/src/commands/missions.ts`: activate, resume, a widening `settings` change, and idea
 * adopt and reject), which reads `ETHOS_AGENT_SHELL=1` that `extensions/tools-terminal/src/index.ts`,
 * `extensions/tools-process/src/spawn.ts` and `extensions/tools-code/src/index.ts` set on every
 * command they run; pinned by `missions-cli.test.ts` "from an agent shell" and and `missions-cli-reports-ideas.test.ts`
 * "idea adopt and reject from an agent shell are both refused", `tools-terminal.test.ts` "agent-shell marker",
 * `spawn.test.ts` and `run-code.test.ts`. LIMITATION: a tripwire, not a boundary. A shell that unsets the variable
 * (`env -u ETHOS_AGENT_SHELL`) bypasses it, and a remote backend is not given it; the sandbox is the
 * real boundary. `ethos initiatives` has the same gap (not changed here).
 * Limitation: no chat-channel surface mints `owner:<platform>:<id>` yet; when one does, it must check
 * the sender against the channel owner itself. Until then only the CLI and the web mint an owner
 * actor. A caller that lies about the id is not caught here.
 */
export const WIDENING_REQUIRES_OWNER: readonly string[] = ['owner:*', 'web:admin', 'cli'];

/** `owner:<platform>:<id>` with both parts non-empty and free of `:` and whitespace, or `web:admin` / `cli` exactly. */
const OWNER_ID = /^(?:owner:[^:\s]+:[^:\s]+|web:admin|cli)$/;

export function isOwnerActor(actor: CharterActor): boolean {
  // `RegExp.test` coerces its argument, so `['cli']` would pass: only a real string can be an owner.
  return typeof actor.id === 'string' && OWNER_ID.test(actor.id);
}

/** `mission:<id>`: a mission acting on itself (never an owner). */
export const missionActor = (missionId: string): MissionActor =>
  `mission:${missionId}` as MissionActor;
