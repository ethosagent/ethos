import {
  type createMissionPosture,
  type MissionCharterService,
  resolveMissionCodingAgent,
} from '@ethosagent/mission-runner';
import type { MissionStoreNoUpdate } from '@ethosagent/types';
import type { ComposeMissionsDeps } from './compose-missions-types';

export interface AssertMayActDeps {
  built(): {
    view: Pick<MissionStoreNoUpdate, 'getMission'>;
    charters: Pick<MissionCharterService, 'load'>;
  };
  posture: ReturnType<typeof createMissionPosture> | undefined;
  codingAgents: ComposeMissionsDeps['codingAgents'];
}

/**
 * Throws `posture_*` or `coding_agent_unknown` when a level 1+ mission may not be (re)activated:
 * its posture is not a sandbox (or no posture port is wired: `posture_unchecked`) or no registered
 * runner has its coding agent. A mission with no readable charter is left to the revalidation that
 * follows activation. Enforcer of "L1 with a local posture is refused at transition" (called by
 * `composeMissions`' `transition`); pinned by `compose-missions-posture.test.ts`.
 * Limitation: this runs only on a move TO `active` (activate, resume). A level raise on an active
 * mission, a charter save and a kill-switch resume do not pass through it; the tick covers them
 * (`MissionRunner.#actingRefusal`: 'the tick pauses an active mission whose posture turned local',
 * `mission-posture.test.ts`; 'save refuses an unregistered runner; activation and the tick
 * re-check it', `compose-missions-posture.test.ts`) and so does the per-call guard
 * (`MissionActGuard.check`, `mission-act-guard.test.ts`): a tick of delay, not an unchecked act.
 */
export function createAssertMayAct(d: AssertMayActDeps): (missionId: string) => Promise<void> {
  return async (missionId) => {
    const b = d.built();
    const row = b.view.getMission(missionId);
    if (row === null || row.level < 1) return;
    const charter = await b.charters.load(missionId);
    if (charter === null) return;
    const posture = d.posture
      ? await d.posture(row, charter)
      : { ok: false as const, code: 'posture_unchecked' };
    if (!posture.ok) {
      throw new Error(
        `${posture.code}: mission ${missionId} at level ${row.level} acts only inside a sandbox`,
      );
    }
    if (d.codingAgents) {
      const agent = resolveMissionCodingAgent(charter, d.codingAgents);
      if (!agent.ok) {
        throw new Error(
          `${agent.code}: the "${agent.name}" runner is not registered for mission ${missionId}`,
        );
      }
    }
  };
}
