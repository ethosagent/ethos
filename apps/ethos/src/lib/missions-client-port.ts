import { ethosDir } from '@ethosagent/config';
import { createMissionsClientPort, type MissionsClientPort } from '@ethosagent/mcp-server';
import type { PersonalityRegistry, Storage } from '@ethosagent/types';
import { type MissionsRuntime, missionStatusOf, readMissionsSettings } from '@ethosagent/wiring';

// Binds the missions port of the MCP and ACP servers (missions task 5.5, review fix S5) to the
// process's own `MissionsRuntime`, so `mission_read`, pause, resume, undo, skip and draft-create work
// from a connected client. The actor is `cli` (an owner id, needed for pause/resume/undo), which is
// why the port itself refuses every answer but `skip`: a connected agent can never approve. Enforcers:
// `createMissionsClientPort` (apps/mcp-server/src/missions-port.ts), `callMissionTool` and
// `handleMissionsRpc`. Pinned by `__tests__/missions-client-port.test.ts` here.
/** `bindMissionsClientPort` for a loop runtime (`createAgentLoop`'s result) and the process Storage. */
export function missionsPortOf(
  runtime: { missions: MissionsRuntime; personalities: Pick<PersonalityRegistry, 'get'> },
  storage: Storage,
): MissionsClientPort {
  return bindMissionsClientPort({
    missions: runtime.missions,
    personalities: runtime.personalities,
    storage,
    dataDir: ethosDir(),
  });
}

export function bindMissionsClientPort(deps: {
  missions: Pick<
    MissionsRuntime,
    'open' | 'transition' | 'answerQuestion' | 'undoAction' | 'openQuestions' | 'save'
  >;
  personalities: Pick<PersonalityRegistry, 'get'>;
  storage: Storage;
  dataDir: string;
}): MissionsClientPort {
  return createMissionsClientPort({
    runtime: deps.missions,
    personalities: deps.personalities,
    enabled: async () => (await readMissionsSettings(deps.storage, deps.dataDir)).enabled === true,
    statusOf: missionStatusOf,
    actor: 'cli',
  });
}
