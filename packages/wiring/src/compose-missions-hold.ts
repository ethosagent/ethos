// The mission side of a goal hold: a mission that cannot act (paused, stopped, ended, gone) parks its
// running goals instead of letting them run down their attempts and budget against a grant gate that
// refuses every tool call (`mission_not_actionable:*`); a mission that is active again resumes the goals
// it parked. The goal runner owns the mechanism (`GoalRunner.hold` / `resume`, extensions/goal-runner/src/hold.ts:
// `interrupted` with a `Held: ` errorText, the same attempt continues on resume, no attempt is judged or counted);
// this file only decides WHEN, once per mission tick (`createMissionTick`).
//
// What enforces it (rule 12): pinned by __tests__/compose-missions-hold.test.ts.
//   - a non-active mission's live goals are held ....... `holdPass`, "pausing a mission holds its running goal"
//   - an active mission's held goals are resumed ....... `holdPass`, "resuming the mission resumes the held goal"
//   - goals that are not a mission's, or were stopped for another reason (a crash, a budget stop), are left alone
//       ........................................... `holdPass`, "leaves a goal alone ..."
// Limitations (no enforcer): the pass runs once per tick, so a pause lands on a goal at the next tick; until then
// the run's own refused tool calls hold it (goal-runner `refusedByOwner`). `GoalRunner.hold` reaches only runs of the
// runner the host bound, so a goal live on another runner is held by that second rule alone.
import { HELD_PREFIX } from '@ethosagent/goal-runner';
import type { Goal, GoalStatus, MissionStoreNoUpdate } from '@ethosagent/types';

/** The goal runner's side, bound late by the loop host (like `startGoal`). */
export interface MissionGoalHoldPort {
  hold(goalId: string, reason: string): boolean;
  resume(goalId: string): Promise<boolean>;
}

export interface MissionGoalHoldDeps extends MissionGoalHoldPort {
  list(opts: { status: GoalStatus }): Goal[];
}

const LIVE: readonly GoalStatus[] = ['planning', 'running', 'judging', 'retrying'];
const MISSION_ORIGIN = 'mission:';

export interface HoldPassResult {
  held: string[];
  resumed: string[];
}

/** One pass over the goals of missions; never throws (a failing port is reported through `warn`). */
export async function holdPass(
  d: MissionGoalHoldDeps,
  view: Pick<MissionStoreNoUpdate, 'getMission'>,
  warn: (message: string) => void,
): Promise<HoldPassResult> {
  const out: HoldPassResult = { held: [], resumed: [] };
  const stateOf = (goal: Goal): string | undefined =>
    view.getMission(goal.origin.slice(MISSION_ORIGIN.length))?.state;
  const missionGoals = (status: GoalStatus): Goal[] =>
    d.list({ status }).filter((g) => g.origin.startsWith(MISSION_ORIGIN));
  try {
    for (const status of LIVE) {
      for (const goal of missionGoals(status)) {
        const state = stateOf(goal) ?? 'gone';
        if (state === 'active') continue;
        if (d.hold(goal.id, `its mission is ${state}`)) out.held.push(goal.id);
      }
    }
    for (const goal of missionGoals('interrupted')) {
      if (!goal.errorText?.startsWith(HELD_PREFIX) || stateOf(goal) !== 'active') continue;
      if (await d.resume(goal.id)) out.resumed.push(goal.id);
    }
  } catch (err) {
    warn(`mission goal hold pass failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}
