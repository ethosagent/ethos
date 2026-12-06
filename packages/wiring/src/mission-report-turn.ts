import type { AgentLoop } from '@ethosagent/core';
import type { MissionReportTurnPort } from '@ethosagent/mission-runner';

export interface MissionReportTurnDeps {
  loop: Pick<AgentLoop, 'run'>;
  /** Every tool the loop can run NOW (built-ins, plugins and MCP); read at each turn, so late registrations are hidden too. */
  registeredTools: () => readonly string[];
}

/**
 * Binds the mission reporter's turn port to the loop (plan missions D19, Task 1.8): one turn on the
 * owning personality, so its SOUL.md and static prefix are the system prompt, unchanged. The
 * reporter's facts are the turn's user message; nothing is added to the prompt here.
 *
 * - Private audience: the owner's, passed on every call (`audience-census.test.ts`).
 * - No tools: `toolsetOverride: []` empties the built-in toolset, and `toolsetExclude` names every
 *   registered tool because MCP and plugin tools are gated by the personality's own allowlists,
 *   not by its toolset. A tool registered after the turn starts cannot appear in it.
 * - The reporter drains the returned iterator (`mission-report-prompt.test.ts`).
 * Pinned by `__tests__/mission-report-turn.test.ts`.
 */
export function createMissionReportTurn(deps: MissionReportTurnDeps): MissionReportTurnPort {
  return {
    runTurn: (input) =>
      deps.loop.run(input.text, {
        sessionKey: input.sessionKey,
        roomAudience: input.roomAudience,
        initiator: 'system',
        personalityId: input.personalityId,
        userId: input.userId,
        toolsetOverride: [],
        toolsetExclude: [...deps.registeredTools()],
      }),
  };
}
