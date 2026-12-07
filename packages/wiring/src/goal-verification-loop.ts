// What `buildAgentLoop` needs from goal verification, kept out of build-agent-loop.ts (size budget): the
// families closure, the ONE `createGoalVerification` call, and the shapes it hands the runner and the hosts.
// Guarantees and their pins live in goal-verification.ts; the loop-level pins are
// __tests__/goal-verification-wiring.test.ts. A judge's LLM is built from its own alias / provider entry only (never the
// worker's full config): `llmFor` / `llmForProvider` below; pinned by __tests__/goal-verification-loop.test.ts.

import { resolveGoalVerifier } from '@ethosagent/config';
import type { GoalRunner } from '@ethosagent/goal-runner';
import type { ReviewGoalStore } from '@ethosagent/goal-store/review';
import {
  computeVerifierMetrics,
  type GoalReviewService,
  type MetricsSource,
  type VerifierMetrics,
} from '@ethosagent/goal-verifier';
import type { GoalStore, GoalVerificationStore, SecretsResolver } from '@ethosagent/types';
import type { BuildAgentLoopDeps } from './build-agent-loop';
import { createGoalHistory, type GoalHistory } from './goal-history';
import {
  createGoalVerification,
  type GoalVerification,
  type GoalVerificationInput,
  type ReviewRunner,
} from './goal-verification';
import {
  aliasWiringConfig,
  providerWiringConfig,
  workerFamilies,
} from './goal-verification-models';
import type { WiringConfig } from './index';
import { createMissionWorkspaces, withMissionWorkspace } from './mission-verified-sha';
import { resolveTurnWorkdir } from './project-context-floor';
import type { WiringContext } from './types';

// Read-only planning toolset. The Tool contract carries no read-only/mutates
// signal (only `toolset` groups), so planning is gated by an explicit allowlist
// of known non-mutating tool names, intersected with the personality's toolset.
// This deliberately excludes goal_complete and every mutating/execution tool:
// the planning turn investigates and writes a plan, it must not change state.
// When the personality toolset can't be resolved the intersection is empty
// (planning still produces a plan from the goal text) — never the full toolset.
const GOAL_PLAN_READONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'search_files',
  'web_search',
  'web_extract',
  'memory_read',
  'session_search',
  'session_list_by_date',
  'team_memory_read',
  'team_memory_search',
  // `goal_propose_checks` writes only its own goal's draft row; the goal comes
  // from the session key (`goalIdFromPlanSession`, extensions/tools-goals), pinned by
  // the test "propose_checks refuses outside a planning session". No workspace state changes.
  'goal_propose_checks',
]);
const DRAFT_TOOL = 'goal_propose_checks';

/** `CreateAgentLoopResult.goals`: the store and the runner that executes it, plus the verifier-first fields. */
export interface LoopGoals {
  store: GoalStore;
  executor: GoalRunner;
  /**
   * The verifier-first fields, all present or all absent: absent when `goals.verifier.mode` is `off` and no
   * locked or parked goal is waiting, and hosts then offer no approval surface. `verification`, `review` and
   * `dockerAvailable` are exactly the fields of `LoopGoals` (apps/ethos/src/lib/goal-slash.ts), so a host
   * forwards the pair as is; `alreadyPassing` is deliberately never set (goal-verification.ts).
   */
  verification?: Pick<
    GoalVerificationStore,
    'latestDraft' | 'getLock' | 'saveDraft' | 'listEvidence'
  >;
  /** The ONE review service (every human decision on a goal's checks goes through it). */
  review?: GoalReviewService;
  dockerAvailable?: () => Promise<boolean>;
  /** The whole composition: channel approvers, SQL drivers, the disk-cap note, the mode in force. */
  composed?: GoalVerification;
  /**
   * Present exactly when no verifier is composed (mode `off`, nothing waiting): the review face of past goals
   * (evidence list, evidence read, reopen), kept so turning the verifier off does not hide history (P29).
   */
  history?: GoalHistory;
  /**
   * Read-only verification metrics for `[since, until]` (epoch ms). Composed whatever the verifier mode, because
   * the false-done rate must stay readable for past goals (P29). Pinned by goal-verification-wiring.test.ts "F2".
   */
  metrics(window: { since: number; until: number }): Promise<VerifierMetrics>;
}

export interface LoopGoalVerificationInput {
  wiringCtx: WiringContext;
  config: WiringConfig;
  /** The loop's build deps: the main `llm`, the usage meter, the alias factory, the tool-composition result. */
  deps: Pick<BuildAgentLoopDeps, 'llm' | 'usageMeter' | 'llmForConfig' | 'toolsResult' | 'infra'>;
  goalStore: ReviewGoalStore & MetricsSource;
  activePerson: Parameters<typeof resolveTurnWorkdir>[0] & { id: string };
  secrets: SecretsResolver;
  runner: () => ReviewRunner;
  /** Test seam: the check sandbox in place of the docker one (mission-verify-merge-e2e.test.ts). */
  sandbox?: GoalVerificationInput['sandbox'];
}

export interface LoopGoalVerification {
  verification: GoalVerification | null;
  /** A planning turn's toolset: the personality's read-only tools, plus `goal_propose_checks` when checks are drafted (never under the kill switch). */
  planToolset(personalityToolset: readonly string[] | undefined): string[];
  /** Spread into `GoalRunnerConfig`: nothing at all when no verifier is composed. */
  forRunner: Partial<{
    verifier: GoalVerification['verifier'];
    verifierMode: GoalVerification['mode'];
  }>;
  /** `CreateAgentLoopResult.goals` for this loop. */
  goalsResult(executor: GoalRunner): LoopGoals;
}

/** Composed ONCE per loop; `null` verification when mode is off and nothing waits (then the runner is unchanged). */
export async function composeLoopGoalVerification(
  i: LoopGoalVerificationInput,
): Promise<LoopGoalVerification> {
  const { wiringCtx, deps } = i;
  const { personalities } = deps.infra;
  const overrides = resolveGoalVerifier(i.config).families;
  const familiesOf = (id: string) => workerFamilies(i.config, personalities.get(id), id, overrides);
  // G-MSN-VERIFY: a mission goal's checks run on the host checkout of the commit they stamp.
  const missionWs = createMissionWorkspaces({
    materialize: (g) => deps.infra.missionAct.materialize(g),
    contained: (g) => deps.infra.missionAct.containedGoal(g),
  });
  const verification = await createGoalVerification({
    config: i.config,
    dataDir: wiringCtx.dataDir,
    storage: wiringCtx.storage,
    goalStore: i.goalStore,
    usageMeter: deps.usageMeter,
    llmFor: (alias) => deps.llmForConfig(aliasWiringConfig(i.config, alias)),
    llmForProvider: (key) => deps.llmForConfig(providerWiringConfig(i.config, key)),
    mainLlm: deps.llm,
    workerModelFamilies: (id) => familiesOf(id).families,
    unknownWorkerAliases: (id) => familiesOf(id).unknown,
    primaryWorkerFamily: (id) => familiesOf(id).primary,
    executionPostureFor: deps.toolsResult.executionPostureFor,
    workdirFor: (goal) =>
      missionWs.workdirOf(
        goal,
        resolveTurnWorkdir(personalities.get(goal.personalityId) ?? i.activePerson, {
          dataDir: wiringCtx.dataDir,
          cwd: wiringCtx.workingDir,
        }) ?? wiringCtx.workingDir,
      ),
    missionSandboxed: (goal) => missionWs.sandboxed(goal),
    // The human-approval path builds the lock outside the wrapper: materialize here too (the entry
    // stays live until the next wrapped call resets it; `workerSandboxed` is only read inside one).
    prepareWorkspace: async (goal) => {
      if (missionWs.materialized(goal)) return; // inside `withMissionWorkspace.autoLock`: already done
      const r = await missionWs.prepare(goal);
      if (r !== null && !r.ok) throw new Error(`mission_workspace_${r.code}`);
    },
    secrets: i.secrets,
    logger: wiringCtx.log,
    runner: i.runner,
    // A mission goal's `http` checks go through its mission's `missionFetch` (plan D22).
    fetchFor: (goal) => deps.infra.missionAct.httpFetchFor(goal),
    defaultPersonalityId: i.activePerson.id,
    ...(i.sandbox ? { sandbox: i.sandbox } : {}),
  });
  return {
    verification,
    planToolset: (personalityToolset) => {
      const toolset = (personalityToolset ?? []).filter((t) => GOAL_PLAN_READONLY_TOOLS.has(t));
      if (verification && !verification.finishOnly && !toolset.includes(DRAFT_TOOL))
        toolset.push(DRAFT_TOOL);
      return toolset;
    },
    forRunner: verification
      ? {
          // A mission goal is checked on, and its `verified` result stamped with, the materialized commit.
          verifier: withMissionWorkspace(verification.verifier, missionWs),
          verifierMode: verification.mode,
        }
      : {},
    goalsResult: (executor) => ({
      store: i.goalStore,
      executor,
      metrics: (w) =>
        computeVerifierMetrics({
          store: i.goalStore,
          usage: async (from, to) =>
            deps.infra.sessionCompose.usageLedger.rowsByKind('goal_judge', from, to),
          since: w.since,
          until: w.until,
        }),
      ...(verification
        ? {
            verification: i.goalStore,
            review: verification.review,
            dockerAvailable: verification.dockerAvailable,
            composed: verification,
          }
        : {
            history: createGoalHistory({
              dataDir: wiringCtx.dataDir,
              storage: wiringCtx.storage,
              goalStore: i.goalStore,
            }),
          }),
    }),
  };
}
