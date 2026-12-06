// The `mission-tick` system cron job (plan missions Task 1.7): one `MissionsRuntime.tick`.
//
// Like `initiative-tick`, the job carries no prompt and no toolset. Nothing is built until
// `missions.db` exists or the constitution turns missions on, so an install that never used missions
// builds no loop. Then the loop is built once per process and reused (released at process exit; the
// host has no hook for it). `ethos gateway` and `ethos serve` both run the cron scheduler, so the tick
// may start in both: `MissionsRuntime.tick` takes `missions.tick.lock` and the loser skips
// (pinned by packages/wiring/src/__tests__/compose-missions.test.ts, "two runners on one db ...").
import { join } from 'node:path';
import { type EthosConfig, ethosDir } from '@ethosagent/config';
import type { CreateAgentLoopResult } from '@ethosagent/wiring';
import { readMissionsConstitution } from '@ethosagent/wiring';
import { createAgentLoop, getStorage } from '../wiring';

let runtime: Promise<CreateAgentLoopResult> | undefined;

export async function runMissionTickOnce(config: EthosConfig): Promise<string> {
  if (!runtime) {
    const storage = getStorage();
    const enabled =
      (await readMissionsConstitution(storage, ethosDir())).missions?.enabled === true;
    if (!enabled && !(await storage.exists(join(ethosDir(), 'missions.db')))) {
      return 'Missions are off; nothing to do';
    }
    runtime = createAgentLoop(config);
    runtime.catch(() => {
      runtime = undefined; // a failed build retries on the next tick; the caller below reports it
    });
  }
  const { missions } = await runtime;
  const report = await missions.tick();
  if (report.skipped) return `Mission tick skipped (${report.skipped})`;
  const { missions: ticked } = report.result;
  return `Mission tick: ${ticked.length} mission(s)${report.result.enabled ? '' : ', missions disabled'}`;
}
