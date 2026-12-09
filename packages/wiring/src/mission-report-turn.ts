import type { AgentLoop } from '@ethosagent/core';
import type { MissionReportTurnPort } from '@ethosagent/mission-runner';

export interface MissionReportTurnDeps {
  loop: Pick<AgentLoop, 'run'>;
  /** Every tool the loop can run when a turn starts (built-ins, plugins and MCP); read at each turn. */
  registeredTools: () => readonly string[];
}

/**
 * Binds the mission reporter's turn port to the loop (plan missions D19, Task 1.8): one turn on the
 * owning personality, so its SOUL.md and static prefix are the system prompt, unchanged except that
 * the tool definitions are empty. The reporter's facts are the turn's user message; nothing is added
 * to the prompt here.
 *
 * - Audience: `roomAudience` is passed on every call (`audience-census.test.ts`); the reporter picks
 *   `private` only for `local` and the owner's own DM (`MissionReporter.#runTurn`, pinned by
 *   `reporter-audience.test.ts`).
 * - No `userId`: web and CLI owner turns pass none, so the prefix matches theirs and the first-contact
 *   injector (`createFirstContactInjector`, which needs a `userId`) does not fire. The session key
 *   starts `mission:`, which `turnWasShared` and `evaluateEligibility` refuse, so memory capture, the
 *   improvement fork, learning cases and world builds skip it (`__tests__/mission-report-turn.test.ts`,
 *   "report sessions feed no learner").
 * - No tools offered: `toolsetOverride: []` empties the built-in toolset, and `toolsetExclude` names
 *   every tool registered when the turn starts, because MCP and plugin tools are gated by the
 *   personality's own allowlists, not by its toolset. A tool registered after the turn starts is not
 *   in that list: `MissionReporter` fails the turn on any `tool_start`, so a call would be a failed
 *   attempt with no body stored (`reporter-retry.test.ts`, "a tool_start fails the turn").
 *   `mission-report-turn.test.ts` pins that an allowed plugin tool is not offered.
 * - Cancellation: `abortSignal` is the reporter's timeout or runtime disposal.
 * - The reporter drains the returned iterator (`mission-report-prompt.test.ts`).
 */
export function createMissionReportTurn(deps: MissionReportTurnDeps): MissionReportTurnPort {
  return {
    runTurn: (input) =>
      deps.loop.run(input.text, {
        sessionKey: input.sessionKey,
        roomAudience: input.roomAudience,
        initiator: 'system',
        personalityId: input.personalityId,
        abortSignal: input.abortSignal,
        // MSN-002: no personality memory in a mission turn's prompt (`mission-report-turn.test.ts`, "passes skipMemoryPrefetch").
        skipMemoryPrefetch: true,
        // No host-cwd AGENTS.md / CLAUDE.md (`mission-no-host-context.test.ts`).
        skipProjectContext: true,
        toolsetOverride: [],
        toolsetExclude: [...deps.registeredTools()],
      }),
  };
}
