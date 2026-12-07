import type { MissionActGuard } from './guard';
import { type CodingAgentRegistry, resolveMissionCodingAgent } from './posture';

/**
 * The `AcpMissionDeps.canStart` an ACP runner asks before it touches a mission's box. A mission
 * starts a coding agent only when the act guard passes (`MissionActGuard.check`: active, enabled,
 * chartered, sandbox posture), the mission is at level 1 or above (the guard skips the posture at
 * level 0 and a level-0 mission executes nothing), and `runnerName` is the charter's resolved coding
 * agent (`resolveMissionCodingAgent`), so a mission that names `gemini` never runs `claude`. Codes:
 * the guard's own, `above_level`, `coding_agent_unknown`, `coding_agent_mismatch`; the runner turns
 * one into `mission_not_actionable:<code>`. A guard that throws throws here and the runner's caller
 * sees a failed job: never an ok.
 * Enforcer: this function; pinned by `mission-can-start.test.ts`.
 */
export function createMissionCanStart(deps: {
  guard: Pick<MissionActGuard, 'check'>;
  codingAgents: CodingAgentRegistry;
}): (missionId: string, runnerName: string) => Promise<{ ok: true } | { ok: false; code: string }> {
  return async (missionId, runnerName) => {
    const guarded = await deps.guard.check(missionId);
    if (!guarded.ok) return { ok: false, code: guarded.code };
    if (guarded.mission.level < 1) return { ok: false, code: 'above_level' };
    const agent = resolveMissionCodingAgent(guarded.charter, deps.codingAgents);
    if (!agent.ok) return { ok: false, code: agent.code };
    if (agent.name !== runnerName) return { ok: false, code: 'coding_agent_mismatch' };
    return { ok: true };
  };
}
