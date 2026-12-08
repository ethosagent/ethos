import {
  type MissionAudit,
  type MissionCharterService,
  MissionPlanner,
  type PremortemPort,
  type VersionPlanPort,
} from '@ethosagent/mission-runner';
import type { MissionStoreNoUpdate } from '@ethosagent/types';
import type { ActParts } from './compose-missions-act';
import type { QuestionPartsDeps } from './compose-missions-questions';
import type { ComposeMissionsDeps } from './compose-missions-types';
import { planPrompt, premortemPrompt } from './mission-think-prompts';
import { createMissionThinkTurn } from './mission-think-turn';
import { createVersionVerifier } from './mission-version-verifier';

// The Think half of the production Think to Act path, composed (plan missions, `think-act-design`):
// the version planner, the pre-mortem and the version verifier, bound to the loop's Think turn. Kept
// out of compose-missions.ts (size limit); that file calls `buildThinkParts` once per opened ledger
// and passes the two halves of the result through.

export interface ThinkPartsDeps {
  view: MissionStoreNoUpdate;
  audit: MissionAudit;
  /** The store handle the audit appends to; `atomic` is one write transaction on it. */
  store: { atomic<T>(fn: () => T): T };
  act: Pick<ActParts, 'budget'>;
  charters: Pick<MissionCharterService, 'load'>;
  deps: Pick<ComposeMissionsDeps, 'goalStore' | 'thinkLoop' | 'gitExec'>;
}

export interface ThinkParts {
  /** For `buildQuestionParts`: the pre-mortem and the verifier behind `MissionVersions`. */
  questions: Pick<QuestionPartsDeps, 'premortem' | 'verifier'>;
  /** For `MissionRunner`: the planner that turns a locked version into backlog items. */
  runner: { planner: MissionPlanner };
}

export function buildThinkParts(d: ThinkPartsDeps): ThinkParts {
  const { view, deps } = d;
  const turn =
    deps.thinkLoop === undefined
      ? undefined
      : createMissionThinkTurn({ ...deps.thinkLoop, budget: d.act.budget, store: view });
  const personalityOf = (missionId: string): string => {
    const mission = view.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    return mission.personalityId;
  };
  // Each port's answer is untrusted data: `parsePremortem` and `parseVersionPlan` are its only readers.
  const premortem: PremortemPort | undefined = turn && {
    draft: (input) =>
      turn({
        missionId: input.missionId,
        personalityId: personalityOf(input.missionId),
        kind: 'premortem',
        versionId: input.versionId,
        text: premortemPrompt(input),
      }),
  };
  const plan: VersionPlanPort | undefined = turn && {
    draft: (input) =>
      turn({
        missionId: input.missionId,
        personalityId: personalityOf(input.missionId),
        kind: 'plan',
        versionId: input.versionId,
        text: planPrompt(input),
      }),
  };
  const verifier = createVersionVerifier({
    view,
    goals: deps.goalStore,
    gitExec: deps.gitExec,
    remoteOf: async (missionId) => (await d.charters.load(missionId))?.grant.git?.remote,
  });
  return {
    questions: { ...(premortem ? { premortem } : {}), verifier },
    runner: {
      planner: new MissionPlanner({
        llm: plan,
        store: view,
        audit: d.audit,
        atomic: (fn) => d.store.atomic(fn),
      }),
    },
  };
}
