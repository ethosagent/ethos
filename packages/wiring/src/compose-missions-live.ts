import {
  type MissionCharterService,
  type MissionLive,
  missionLiveOf,
  STRUCTURAL_GOAL_EVENTS,
} from '@ethosagent/mission-runner';
import type { Constitution, GoalEvent, MissionBudgetCaps } from '@ethosagent/types';
import { capsOf } from './compose-missions-act';
import type { MissionGoalAudit } from './compose-missions-export';
import type { ComposeMissionsDeps, MissionsReadView } from './compose-missions-types';

// `MissionsRuntime.liveOf` (plan B1): the composition root holds both the mission ledger's read view and
// the goal store, so the live view is assembled here and nowhere else. Reads only, no lock. The goal reads
// come from the goal audit when the host has one (a surface process: the CLI, the web without a loop) and
// from the loop's goal store otherwise. Pinned by `__tests__/compose-missions-live.test.ts`.

type GoalReads = Pick<MissionGoalAudit, 'get' | 'latestEventOf'> & {
  getEvents?: ComposeMissionsDeps['goalStore']['getEvents'];
};

/** The newest structural event: one indexed read when the store has `latestEventOf`, else a scan. */
function lastStructural(reads: GoalReads, goalId: string): GoalEvent | null {
  if (reads.latestEventOf !== undefined) return reads.latestEventOf(goalId, STRUCTURAL_GOAL_EVENTS);
  const events = reads.getEvents?.(goalId) ?? [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e !== undefined && STRUCTURAL_GOAL_EVENTS.includes(e.eventType)) return e;
  }
  return null;
}

async function capsOrNone(
  charters: Pick<MissionCharterService, 'load'>,
  constitution: () => Promise<Constitution>,
  missionId: string,
): Promise<MissionBudgetCaps | undefined> {
  try {
    return await capsOf(charters, constitution, missionId);
  } catch {
    // An unreadable charter or constitution shows no budget lines; the rest of the view still renders.
    return undefined;
  }
}

/** True when the mission's charter grants a git remote; an unreadable charter grants none here (no `landing` rows). */
async function grantsRemote(
  charters: Pick<MissionCharterService, 'load'>,
  missionId: string,
): Promise<boolean> {
  try {
    return ((await charters.load(missionId))?.grant.git?.remote ?? '') !== '';
  } catch {
    return false;
  }
}

export function liveOfRuntime(
  guarded: <T>(fn: () => Promise<T>) => Promise<T>,
  inert: () => Promise<boolean>,
  build: () => { view: MissionsReadView; charters: Pick<MissionCharterService, 'load'> },
  constitution: () => Promise<Constitution>,
  deps: Pick<ComposeMissionsDeps, 'goalStore' | 'goalAudit'>,
): (missionId: string) => Promise<MissionLive | null> {
  return (missionId) =>
    guarded(async () => {
      if (await inert()) return null;
      const { view, charters } = build();
      const mission = view.getMission(missionId);
      if (mission === null) return null;
      const audit = deps.goalAudit === undefined ? undefined : await deps.goalAudit();
      const reads: GoalReads = audit ?? deps.goalStore;
      const caps = await capsOrNone(charters, constitution, missionId);
      // Work lands only at level 2+ with a granted remote (`MissionLander`); only then is a done item `landing`.
      const lands = mission.level >= 2 && (await grantsRemote(charters, missionId));
      return missionLiveOf({
        lands,
        mission,
        backlog: view.listBacklog(missionId),
        events: view.listEvents(missionId),
        ...(caps === undefined ? {} : { caps }),
        goalOf: (goalId) => {
          try {
            return { goal: reads.get(goalId), last: lastStructural(reads, goalId) };
          } catch {
            // A goal row that cannot be read shows its item's own state, not an error page.
            return { goal: null, last: null };
          }
        },
      });
    });
}
