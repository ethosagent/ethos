import type { AgentLoop } from '@ethosagent/core';
import {
  type ComposeMissionsDeps,
  composeMissions,
  type MissionsRuntime,
} from './compose-missions';
import { createMissionReportTurn } from './mission-report-turn';

/**
 * `composeMissions` bound to the agent loop that `buildAgentLoop` just built: report turns run on
 * `loop` with every registered tool excluded (`createMissionReportTurn`), and only the configured
 * owner's own chat runs a report `private` (`MissionReportTurnInput.roomAudience`; `outbox`
 * supplies the owner target, absent means no external chat counts as the owner's).
 */
export function composeLoopMissions(
  base: Omit<ComposeMissionsDeps, 'initiatives' | 'isOwnerDm' | 'reportTurn'>,
  host: {
    loop: AgentLoop;
    tools: { getAvailable(): Array<{ name: string }> };
    outbox?: { ownerTarget(platform: string): string | undefined } | undefined;
    initiatives: ComposeMissionsDeps['initiatives'];
  },
): MissionsRuntime {
  return composeMissions({
    ...base,
    initiatives: host.initiatives,
    isOwnerDm: (platform, chatId) => {
      const owner = host.outbox?.ownerTarget(platform);
      return owner !== undefined && owner === chatId;
    },
    reportTurn: createMissionReportTurn({
      loop: host.loop,
      registeredTools: () => host.tools.getAvailable().map((t) => t.name),
    }),
  });
}
