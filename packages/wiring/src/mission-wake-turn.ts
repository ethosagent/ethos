import type { AgentLoop } from '@ethosagent/core';
import type { WakeTurnPort } from './compose-missions-wake-drain';

export interface MissionWakeTurnDeps {
  loop: Pick<AgentLoop, 'run'>;
}

/**
 * Binds the wake drain's turn port to the loop (plan missions 4.7c): one turn on the mission's
 * personality, as the system, in the session `mission:<id>:wake:<wakeupId>`.
 *
 * - The session key starts `mission:`, so every tool call goes through the per-call grant gate for
 *   that mission (`missionTagOf`, `MissionActGuard`), `mission_schedule` finds its mission, and the
 *   learners skip the session (`turnWasShared` / `evaluateEligibility`, as for a report session).
 * - Audience: `roomAudience` is passed on every call (`audience-census.test.ts`). The drain passes
 *   `private`: the wake is the owner's own mission, in no chat.
 * - The toolset is the personality's own, unlike a report turn: a woken mission turn exists to act.
 * - The drain iterates the returned iterator to exhaustion (`compose-missions-wake-drain.test.ts`).
 */
export function createMissionWakeTurn(deps: MissionWakeTurnDeps): WakeTurnPort {
  return {
    runTurn: (input) =>
      deps.loop.run(input.text, {
        sessionKey: input.sessionKey,
        roomAudience: input.roomAudience,
        initiator: 'system',
        personalityId: input.personalityId,
        abortSignal: input.abortSignal,
        // `private` audience would prefetch personality memory into the prompt (context-assembly.ts);
        // a mission never reads it (MSN-002). Pinned by `mission-wake-turn.test.ts`.
        skipMemoryPrefetch: true,
        // No host-cwd AGENTS.md / CLAUDE.md (`mission-no-host-context.test.ts`).
        skipProjectContext: true,
      }),
  };
}
