// The `mission-tick` system cron job (plan missions Task 1.7): one `MissionsRuntime.tick`.
//
// Like `initiative-tick`, the job carries no prompt and no toolset. The host that runs the cron
// scheduler (`ethos gateway`, `ethos boot`, `ethos serve`) hands the tick its OWN missions runtime
// through `setMissionsHost`, so the tick shares that loop's store handle, lock and disposer and
// builds no second `createAgentLoop`. Only when no host registered one (a standalone cron run) is
// a loop built here, and only when missions are on or `missions.db` exists, so an install that
// never used missions builds nothing; that loop is built once per process and reused (released at
// process exit; the host has no hook for it). `MissionsRuntime.tick` takes `missions.write.lock` and
// a loser skips (pinned by packages/wiring/src/__tests__/compose-missions.test.ts, "two runners on
// one db ...", and apps/ethos/src/__tests__/mission-tick.test.ts).
import { join } from 'node:path';
import { type EthosConfig, ethosDir } from '@ethosagent/config';
import type { CreateAgentLoopResult, MissionsRuntime } from '@ethosagent/wiring';
import { readMissionsConstitution } from '@ethosagent/wiring';
import { createAgentLoop, getStorage } from '../wiring';

let runtime: Promise<CreateAgentLoopResult> | undefined;
let host: MissionsRuntime | undefined;

/**
 * A host calls this with the `missions` of the loop it already built (`undefined` to unset). The
 * tick then uses it instead of building a loop of its own. A disposed runtime answers
 * `skipped: 'disposed'`, so a host that tears its loop down needs no cleanup call.
 */
export function setMissionsHost(missions: MissionsRuntime | undefined): void {
  host = missions;
}

export async function runMissionTickOnce(config: EthosConfig): Promise<string> {
  let missions = host;
  if (!missions) {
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
    missions = (await runtime).missions;
  }
  const report = await missions.tick();
  if (report.skipped === 'locked') return `Mission tick skipped (locked): ${report.message}`;
  if (report.skipped) return `Mission tick skipped (${report.skipped})`;
  const { missions: ticked } = report.result;
  return `Mission tick: ${ticked.length} mission(s)${report.result.enabled ? '' : ', missions disabled'}`;
}
