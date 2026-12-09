import {
  type DiagnosePort,
  type MissionAudit,
  type MissionCharterService,
  type MissionDecisionService,
  MissionGoalApprover,
  MissionLander,
  MissionPlanner,
  type PremortemPort,
  type VersionPlanPort,
  yoloActive,
} from '@ethosagent/mission-runner';
import type { MissionStoreNoUpdate } from '@ethosagent/types';
import type { ActParts } from './compose-missions-act';
import type { QuestionPartsDeps } from './compose-missions-questions';
import type { ComposeMissionsDeps } from './compose-missions-types';
import { branchTipOf, ciLogOf, onDefaultBranch } from './mission-default-branch';
import { diagnosePrompt, planPrompt, premortemPrompt } from './mission-think-prompts';
import { createMissionDiagnoseTurn, createMissionThinkTurn } from './mission-think-turn';
import { tickLockState } from './mission-tick-lock';
import { createLandYoloAcceptedPort, landableAt } from './mission-verified-sha';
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
  act: Pick<ActParts, 'budget' | 'constitution'> & Partial<Pick<ActParts, 'bindDiagnoseModel'>>;
  charters: Pick<MissionCharterService, 'load'>;
  deps: Pick<
    ComposeMissionsDeps,
    'goalStore' | 'thinkLoop' | 'gitExec' | 'landTool' | 'goalApproval'
  >;
  /** The question service, built after these parts (`buildQuestionParts`): read per call by the lander. */
  questions?: () => Pick<MissionDecisionService, 'ask' | 'ownerAnswerOf'> | undefined;
}

export interface ThinkParts {
  /** For `buildQuestionParts`: the pre-mortem and the verifier behind `MissionVersions`. */
  questions: Pick<QuestionPartsDeps, 'premortem' | 'verifier'>;
  /** For `MissionRunner`: the planner that turns a locked version into backlog items. */
  runner: {
    tickLock: typeof tickLockState;
    planner: MissionPlanner;
    lander?: MissionLander;
    goalApprover?: MissionGoalApprover;
  };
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
  // Each port's answer is untrusted data: `parsePremortem` and `checkVersionPlan` are its only readers.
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
  // The failure diagnosis's model fallback (plan D2): the same Think loop, but the bridge holds the budget
  // (`modelDiagnosis`, `DIAGNOSE_RESERVE_USD`) and `parseDiagnoseAnswer` is the answer's only reader.
  if (deps.thinkLoop !== undefined) {
    const diagnoseTurn = createMissionDiagnoseTurn(deps.thinkLoop);
    const diagnose: DiagnosePort = {
      diagnose: (input) =>
        diagnoseTurn({
          missionId: input.missionId,
          personalityId: personalityOf(input.missionId),
          itemId: input.itemId,
          goalId: input.goalId,
          text: diagnosePrompt(input),
        }),
    };
    d.act.bindDiagnoseModel?.(diagnose);
  }
  const remoteOf = async (missionId: string) =>
    (await d.charters.load(missionId))?.grant.git?.remote;
  // YOLO as it is NOW: the mission's mode AND the constitution's `missions.allowYolo`, read at each call.
  const yoloOf = async (missionId: string): Promise<boolean> => {
    const mission = view.getMission(missionId);
    return mission !== null && yoloActive(mission.mode, await d.act.constitution());
  };
  const verifier = createVersionVerifier({
    view,
    goals: deps.goalStore,
    gitExec: deps.gitExec,
    remoteOf,
    landable: async ({ missionId, goalId, sha }) =>
      landableAt(deps.goalStore, goalId, sha, await yoloOf(missionId)),
  });
  const { gitExec, landTool } = deps;
  const recordReview = deps.goalStore.recordReview?.bind(deps.goalStore);
  // The lander needs the box (to find the coder's branch), the host git and a tool caller; without
  // all three nothing lands, and a level 2 version is never achieved (the verifier wants the merge).
  const lander =
    gitExec === undefined || landTool === undefined
      ? undefined
      : new MissionLander({
          view,
          goals: deps.goalStore,
          audit: d.audit,
          port: {
            remoteOf,
            onDefault: (missionId, remote, sha) => onDefaultBranch(gitExec, missionId, remote, sha),
            branchTip: (missionId, remote, branch) =>
              branchTipOf(gitExec, missionId, remote, branch),
            call: landTool,
            yoloOf,
            ciLogOf: (missionId, remote, sha) => ciLogOf(gitExec, missionId, remote, sha),
          },
          // YOLO repairs a red CI with a fix item instead of telling the owner (`repairCiRed`).
          ciRepair: { store: view, audit: d.audit },
          ...(recordReview !== undefined && d.questions !== undefined
            ? {
                yoloAccepted: createLandYoloAcceptedPort(deps.goalStore, recordReview, d.questions),
              }
            : {}),
        });
  return {
    questions: { ...(premortem ? { premortem } : {}), verifier },
    runner: {
      // The tick gives its write lock back during a Think model call (`mission-tick-lock.ts`).
      tickLock: tickLockState,
      ...(lander ? { lander } : {}),
      // YOLO locks the checks its own goal drafted (owner decision 4); absent a port, goals wait for a person.
      ...(deps.goalApproval
        ? {
            goalApprover: new MissionGoalApprover({
              view,
              constitution: d.act.constitution,
              audit: d.audit,
              port: deps.goalApproval,
            }),
          }
        : {}),
      planner: new MissionPlanner({
        llm: plan,
        store: view,
        audit: d.audit,
        atomic: (fn) => d.store.atomic(fn),
        tickLock: tickLockState,
      }),
    },
  };
}
