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
  missions?.setQuestionCardSender(questionCardSender);
}

type QuestionCardSender = Parameters<MissionsRuntime['setQuestionCardSender']>[0];
let questionCardSender: QuestionCardSender;

/**
 * The gateway host's sender of question and FYI cards (`createQuestionCardSender`,
 * lib/mission-wiring.ts). A question is asked outside the tick (a goal's tool call), so it is bound
 * to the host runtime at once and to every runtime the tick builds.
 */
export function setMissionQuestionCardSender(send: QuestionCardSender): void {
  questionCardSender = send;
  host?.setQuestionCardSender(send);
}

/** The runtime the card taps act on: the host's own, else the one a tick built. Null when none exists yet. */
export async function missionsForTaps(): Promise<MissionsRuntime | null> {
  if (host) return host;
  return runtime ? (await runtime).missions : null;
}

type MissionNotify = NonNullable<Parameters<MissionsRuntime['setNotify']>[0]>;
let reportNotify: MissionNotify | undefined;

/**
 * The gateway host calls this once it has a gateway (`bindInitiativeHostFor`); each tick hands it
 * to the missions runtime, which sends reports for a chat owner channel through it. A host with no
 * gateway still stores `local` reports and sends none to a chat.
 */
export function setMissionReportNotify(notify: MissionNotify | undefined): void {
  reportNotify = notify;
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
  missions.setNotify(reportNotify);
  missions.setQuestionCardSender(questionCardSender);
  const report = await missions.tick();
  if (report.skipped === 'locked') return `Mission tick skipped (locked): ${report.message}`;
  if (report.skipped) return `Mission tick skipped (${report.skipped})`;
  const { missions: ticked } = report.result;
  return `Mission tick: ${ticked.length} mission(s)${report.result.enabled ? '' : ', missions disabled'}`;
}
