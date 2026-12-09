import { join } from 'node:path';
import { resolveSandbox, type SandboxConfig } from '@ethosagent/config';
import type { AgentLoop } from '@ethosagent/core';
import { UnresolvedSessionError, yoloActive } from '@ethosagent/mission-runner';
import {
  createDeployTool,
  createGitMergeTool,
  createGitNotesCi,
  createGitPushTool,
  createMissionDefineTool,
  createMissionReportTool,
  createMissionScheduleTool,
  createMissionStatusTool,
  createPrMergeTool,
  createPrOpenTool,
  createRepoCreateTool,
  createRollbackTool,
  createServiceCreateTool,
  type MissionCallRef,
} from '@ethosagent/tools-missions';
import {
  type ExecutionPosture,
  type HookRegistry,
  type MissionActor,
  type PersonalityConfig,
  SANDBOX_WORKLOAD_KINDS,
  type SessionStore,
  type Tool,
  type ToolContext,
  type ToolRegistry,
} from '@ethosagent/types';
import {
  type ComposeMissionsDeps,
  composeMissions,
  type MissionsRuntime,
  readMissionsConstitution,
} from './compose-missions';
import { type MissionContained, UNBOUND_GITHUB_TOKENS } from './compose-missions-act';
import type { MissionGoalHoldPort } from './compose-missions-hold';
import { scheduleOverWake } from './compose-missions-wake';
import type { AcpAttemptJobs } from './mission-acp-attempt';
import type { MissionActBinding } from './mission-act-binding';
import {
  createMissionPosturePorts,
  goalOfSessionKey,
  isMissionOrigin,
  type MissionHostPorts,
  ownPrOf,
  UNBOUND_DEPLOY,
  UNBOUND_SERVICES,
} from './mission-act-wiring';
import { bindLocalDeployPorts, boxEgressBlockedOf } from './mission-docker-host';
import { createGoalChecksApproverOver, type GoalChecksReview } from './mission-goal-approval';
import { createLandCaller, LAND_SESSION } from './mission-land-caller';
import { createMissionReportTurn } from './mission-report-turn';
import { missionStatusOf, readMissionsSettings } from './mission-surface';
import { defaultVerificationOf } from './mission-verified-sha';
import { createMissionWakeTurn } from './mission-wake-turn';
import { missionNetworkOpen, missionNetworkRestrictionOf } from './mission-workspace-network';
import { toRoutingConfig } from './resolve-execution-posture';
import { containedInSandbox } from './sandbox-workload-router';

/** What the loop host adds to `composeMissions` for the Act path (Task 2.5c). */
export interface LoopMissionsAct {
  /** `infra.missionAct`: the late-bound path whose grant gate is already the loop's first `before_tool_call` handler. */
  binding: MissionActBinding;
  sessions: Pick<SessionStore, 'getSession'>;
  personalities: { get(id: string): PersonalityConfig | undefined };
  /** `CreateAgentLoopResult.executionPostureFor` of this build: the personality's tool backend. */
  executionPostureFor: (personalityId: string) => ExecutionPosture | undefined;
  /** `config.executionSandbox` (default provider and routing). */
  executionSandbox: SandboxConfig | undefined;
  /** The background job deps (`backgroundDeps`): absent when background jobs are off, so a code goal cannot run on the coding agent. */
  jobs: AcpAttemptJobs | undefined;
  /** `GoalRunner.startGoal`: the goal runner is built before the missions runtime, so it is bound here, not at its construction. */
  startGoal: (goalId: string) => Promise<void>;
  /** `GoalRunner.hold` and `resume`, bound late like `startGoal`: the mission tick parks and resumes mission goals through them. */
  goalHold?: MissionGoalHoldPort | undefined;
  /** The goal review service (`LoopGoals.verification.review`); absent when the verifier is off, and a YOLO goal's checks then wait for a person. */
  goalReview?: GoalChecksReview | undefined;
}

/**
 * The non-owner chat actor `mission_define` saves as, or `null` in a shared room (a group's
 * member must not draft missions; `roomAudience` is `shared` for every non-owner chat). A
 * model-driven call must never be an owner: `isOwnerActor` accepts only `owner:*`, `web:admin` and
 * `cli`, so a draft cannot widen a charter, confirm itself or activate (`MissionCharterService.save`).
 * The `chat-` id namespace is closed to missions (`MissionCharterSchema`, `reserved_id`), so this
 * actor never equals a real mission's. Pinned by `mission-act-e2e.test.ts`, `charter-reserved-id.test.ts`
 * and `mission-act-review-fixes.test.ts` (F7) and `mission-chat-actor.test.ts`.
 */
export const chatActorFor = (
  ctx: Pick<ToolContext, 'platform' | 'roomAudience'>,
): MissionActor | null =>
  ctx.roomAudience === 'shared'
    ? null
    : (`mission:chat-${ctx.platform.replace(/[^a-z0-9]/g, '') || 'chat'}` as MissionActor);

/**
 * `composeMissions` bound to the agent loop that `buildAgentLoop` just built: report turns run on
 * `loop` with every registered tool excluded (`createMissionReportTurn`), and only the configured
 * owner's own chat runs a report `private` (`MissionReportTurnInput.roomAudience`; `outbox`
 * supplies the owner target, absent means no external chat counts as the owner's).
 *
 * Act (Task 2.5c): the runtime gets the sandbox posture, the coding agents `registerAcpJobRunners`
 * registered with mission deps, the session lookup the gate reads, and the mission tools are
 * registered on `tools`. The binding is then bound to the runtime's `act` side, which starts the
 * gate, the ACP deps, the attempt engine choice and `onGoalEnded`.
 */
export function composeLoopMissions(
  base: Omit<
    ComposeMissionsDeps,
    | 'initiatives'
    | 'isOwnerDm'
    | 'reportTurn'
    | 'posture'
    | 'codingAgents'
    | 'sessionKeyOf'
    | 'gitExec'
    | 'thinkLoop'
    | 'landTool'
    | 'defaultSandboxProvider'
    | 'startGoal'
    | 'goalHold'
  >,
  host: {
    loop: AgentLoop;
    tools: Pick<ToolRegistry, 'getAvailable' | 'register'>;
    outbox?: { ownerTarget(platform: string): string | undefined } | undefined;
    initiatives: ComposeMissionsDeps['initiatives'];
    act: LoopMissionsAct;
  },
): MissionsRuntime {
  const { binding } = host.act;
  const defaultSandboxProvider = async () => host.act.executionSandbox?.provider;
  // The host docker binding for a `local` deploy, only for a docker sandbox provider with `docker` on
  // the fixed PATH (`bindLocalDeployPorts`); a host that passes `ports.deploy` keeps its own.
  const egressCeiling = resolveSandbox(host.act.executionSandbox).egressAllow;
  // G-MSN-WSNET (review M1): explicit restrictions (the egress ceiling, the personality's empty allow list) win
  // over the open default. ONE decision (`missionNetworkOpen`) feeds the box (`binding.bind` below) and the deploy.
  const networkRestrictionOf = missionNetworkRestrictionOf({
    personalityIdOf: async (missionId) =>
      (await runtime.open()).view.getMission(missionId)?.personalityId,
    personalities: host.act.personalities,
    ceiling: egressCeiling,
  });
  const localDeploy =
    base.ports?.deploy === undefined
      ? bindLocalDeployPorts({
          provider: host.act.executionSandbox?.provider,
          boxes: binding.boxes,
          configDir: join(base.dataDir, 'mission-docker-config'),
          // A deploy never has more egress than the mission's box (M2): derived from the same plan
          // the sandbox backend applies to the mission's personality. `runtime` is read per call.
          egressBlockedOf: boxEgressBlockedOf({
            boxes: binding.boxes,
            personalityIdOf: async (missionId) =>
              (await runtime.open()).view.getMission(missionId)?.personalityId,
            personalities: host.act.personalities,
            ownerOpenOf: (missionId) =>
              missionNetworkOpen(
                { workspaceNetworkOf: binding.workspaceNetworkOf, networkRestrictionOf },
                missionId,
              ),
            ...(egressCeiling !== undefined ? { ceiling: egressCeiling } : {}),
          }),
        })
      : null;
  const ports: MissionHostPorts = {
    stagingDirOf: binding.stagingDirOf,
    ...base.ports,
    ...(localDeploy !== null ? { deploy: localDeploy } : {}),
  };
  // Late bound: the landing caller needs `runtime` (the gate) and the tools built over it.
  let landCall: NonNullable<ComposeMissionsDeps['landTool']> = async () => ({
    ok: false,
    code: 'not_available',
  });
  const runtime = composeMissions({
    ...base,
    ports,
    landTool: (...a) => landCall(...a),
    ...(host.act.goalReview && base.goalStore.latestDraft
      ? {
          goalApproval: createGoalChecksApproverOver(
            {
              get: (id) => base.goalStore.get(id),
              latestDraft: (id) => base.goalStore.latestDraft?.(id) ?? null,
              getEvents: (id) => base.goalStore.getEvents(id),
              getAttempts: (id) => base.goalStore.getAttempts(id),
              getLock: (id) => base.goalStore.getLock(id),
            },
            host.act.goalReview,
          ),
        }
      : {}),
    initiatives: host.initiatives,
    defaultSandboxProvider,
    posture: createMissionPosturePorts({
      personalities: host.act.personalities,
      routing: async () => toRoutingConfig(host.act.executionSandbox) ?? {},
      defaultSandboxProvider,
      workloads: async () => host.act.executionSandbox?.workloads,
      executionPostureFor: host.act.executionPostureFor,
    }),
    codingAgents: binding.codingAgents,
    startGoal: host.act.startGoal,
    ...(host.act.goalHold ? { goalHold: host.act.goalHold } : {}),
    // A landing's session has no row: its id IS its key, and only that exact shape (`LAND_SESSION`).
    sessionKeyOf: async (sessionId) =>
      LAND_SESSION.test(sessionId)
        ? sessionId
        : ((await host.act.sessions.getSession(sessionId))?.key ?? null),
    gitExec: binding.gitExec,
    thinkLoop: {
      loop: host.loop,
      registeredTools: () => host.tools.getAvailable().map((t) => t.name),
    },
    isOwnerDm: (platform, chatId) => {
      const owner = host.outbox?.ownerTarget(platform);
      return owner !== undefined && owner === chatId;
    },
    wakeTurn: createMissionWakeTurn({ loop: host.loop }),
    reportTurn: createMissionReportTurn({
      loop: host.loop,
      registeredTools: () => host.tools.getAvailable().map((t) => t.name),
    }),
  });
  const landTools = missionTools(runtime, { ...base, ports }, host.act);
  for (const tool of landTools) host.tools.register(tool);
  registerMissionSettleHook(host.loop.hooks, runtime);
  // ADR 0015 (G-MSN-EXEC): the one answer to "does this turn's exec run in the box", asked by the
  // binding's readmit and by the grant gate per call. `goals` unlisted in the workloads means a goal
  // key routes to the normal backend, so nothing is contained (same rule as `containedInSandbox`).
  const contained = containedInSandbox(
    (id) => (id === undefined ? undefined : host.act.executionPostureFor(id)),
    { workloads: host.act.executionSandbox?.workloads ?? SANDBOX_WORKLOAD_KINDS },
  );
  // `rootSessionKey` / `jobId` are what the tool's ctx carries for a delegated child, so the gate and
  // the tool derive the same workspace key (`deriveWorkspaceKey`, security review L4).
  const containedFor: MissionContained = (personalityId, sessionKey, ctx) =>
    contained({
      personalityId,
      sessionKey,
      ...(ctx?.rootSessionKey !== undefined ? { rootSessionKey: ctx.rootSessionKey } : {}),
      ...(ctx?.jobId !== undefined ? { jobId: ctx.jobId } : {}),
      toolName: '',
    });
  binding.bind(runtime.act, host.act.jobs, containedFor, networkRestrictionOf);
  // The tick's landing calls `git_push` and `git_merge` through the SAME gate (with the same
  // containment answer) and the same tools a goal's own turn would use.
  landCall = createLandCaller({
    tools: () => landTools,
    gate: (payload) => runtime.act.gate(payload, containedFor),
    personalityOf: async (missionId) =>
      (await runtime.open()).view.getMission(missionId)?.personalityId,
    workingDir: base.dataDir,
  });
  return runtime;
}

/**
 * A mission goal parked for checks or a review (`GoalRunner.parkGoal` / `parkForReview` fire `goal_awaiting_human`)
 * is settled now, not at the next 5-minute tick; YOLO is re-read under the write lock (`MissionsRuntime.settleGoal`).
 * Any other goal is ignored. Pinned by `compose-missions-settle-goal.test.ts`.
 */
export function registerMissionSettleHook(
  hooks: Pick<HookRegistry, 'registerVoid'>,
  runtime: Pick<MissionsRuntime, 'settleGoal'>,
): () => void {
  return hooks.registerVoid('goal_awaiting_human', async (p) => {
    if (isMissionOrigin(p.origin)) await runtime.settleGoal(p.goalId);
  });
}

const ownMission = <M extends { personalityId: string }>(
  mission: M | null,
  ctx: Pick<ToolContext, 'personalityId'>,
): M | null => (mission !== null && mission.personalityId === ctx.personalityId ? mission : null);

/** `git_push`, `pr_open`, `pr_merge`, `deploy`, `rollback`, `mission_define`, `mission_status` and `mission_report` over the runtime's ports. */
function missionTools(
  runtime: MissionsRuntime,
  base: Pick<ComposeMissionsDeps, 'storage' | 'dataDir' | 'ports' | 'goalStore' | 'githubTokens'>,
  act: LoopMissionsAct,
): Tool[] {
  const resolveMission = async (ctx: ToolContext): Promise<MissionCallRef | null> => {
    let missionId: string | null;
    try {
      missionId = await runtime.act.missionOfKey(ctx.sessionKey);
    } catch (err) {
      if (err instanceof UnresolvedSessionError) return null;
      throw err;
    }
    if (missionId === null) return null;
    const goalId = goalOfSessionKey(ctx.sessionKey);
    return { missionId, ...(goalId !== null ? { goalId } : {}) };
  };
  // A shared room, or another personality's mission, reads as "no mission" (F7): status names
  // what a mission is doing, which only its own personality's private chat is told.
  const statusOf = async (ctx: ToolContext, missionId?: string) => {
    if (ctx.roomAudience === 'shared') return null;
    const { view } = await runtime.open();
    const mission =
      missionId !== undefined
        ? ownMission(view.getMission(missionId), ctx)
        : (view
            .listMissions(ctx.personalityId ? { personalityId: ctx.personalityId } : {})
            .find((m) => m.state !== 'stopped' && m.state !== 'ended') ?? null);
    if (mission === null) return null;
    const settings = await readMissionsSettings(base.storage, base.dataDir);
    return missionStatusOf(mission, view, {
      personalityName: act.personalities.get(mission.personalityId)?.name ?? null,
      enabled: settings.enabled === true,
    });
  };
  // Levels 2 and 3 (`pr_merge`; `deploy`, `rollback`). Each tool re-checks the level itself and the
  // grant gate refuses them `above_level` first. Ports: the GitHub token port is the one the undo
  // ports and the probe use (`ComposeMissionsDeps.githubTokens`, unbound today); the deploy ports
  // are `UNBOUND_DEPLOY` unless the host binds `ports.deploy`.
  const ports = base.ports;
  const levelOf = async (missionId: string): Promise<number> => {
    const mission = (await runtime.open()).view.getMission(missionId);
    if (mission === null) throw new Error('mission_unknown');
    return mission.level;
  };
  // The goal's level and the commit it was verified at; both merge tools refuse any other head.
  const verificationOf: NonNullable<MissionHostPorts['verificationOf']> =
    ports?.verificationOf ??
    defaultVerificationOf(
      base.goalStore,
      async (id) => (await runtime.open()).view.listActions(id),
      // YOLO as it is at THIS merge, not at the decision: the mission's mode AND `missions.allowYolo`, read fresh.
      async (id) => {
        const mission = (await runtime.open()).view.getMission(id);
        return (
          mission !== null &&
          yoloActive(mission.mode, await readMissionsConstitution(base.storage, base.dataDir))
        );
      },
    );
  const deployLedger = {
    run: (...a: Parameters<typeof runtime.act.ledger.run>) => runtime.act.ledger.run(...a),
    actions: async (missionId: string) => (await runtime.open()).view.listActions(missionId),
  };
  // The tool factories are typed by their own argument shapes; the registry holds `Tool<unknown>`.
  const tools: unknown[] = [
    createGitPushTool({
      ledger: runtime.act.ledger,
      exec: act.binding.gitExec,
      bundleOf: act.binding.bundleOf,
      stagingDirOf: act.binding.stagingDirOf,
      verificationOf,
      resolveMission,
    }),
    createPrOpenTool({ ledger: runtime.act.ledger, tokens: UNBOUND_GITHUB_TOKENS, resolveMission }),
    createPrMergeTool({
      ledger: runtime.act.ledger,
      tokens: base.githubTokens ?? UNBOUND_GITHUB_TOKENS,
      resolveMission,
      levelOf,
      verificationOf,
      ownPr: async (pr) => {
        const { view } = await runtime.open();
        return ownPrOf((id) => view.listActions(id))(pr);
      },
      ...(ports?.githubNet ? { net: ports.githubNet } : {}),
    }),
    // `git_merge` fast-forwards the granted local bare repo; CI is the repo's `refs/notes/ci` note.
    createGitMergeTool({
      ledger: runtime.act.ledger,
      exec: act.binding.gitExec,
      resolveMission,
      levelOf,
      verificationOf,
      ciOf: ports?.ciOf ?? createGitNotesCi(act.binding.gitExec),
    }),
    ...[createDeployTool, createRollbackTool].map((make) =>
      make({
        ...UNBOUND_DEPLOY,
        ...ports?.deploy,
        ledger: deployLedger,
        resolveMission,
        levelOf,
        // A deploy takes a hold on the mission's budget before its intent row (`deploy.ts` HOLD_USD).
        budget: runtime.act.budget,
      }),
    ),
    // Level 4 (the guard's MAX_AVAILABLE_LEVEL keeps them out of reach today); no credential or
    // provider is bound, so both answer not_available and record nothing.
    createRepoCreateTool({
      ledger: runtime.act.ledger,
      tokens: UNBOUND_GITHUB_TOKENS,
      resolveMission,
    }),
    createServiceCreateTool({
      ledger: runtime.act.ledger,
      services: UNBOUND_SERVICES,
      // A paid service takes a hold on the mission's budget before the intent row (no `budget`: refused).
      budget: runtime.act.budget,
      resolveMission,
    }),
    createMissionDefineTool({
      charters: { save: (input) => runtime.save(input) },
      resolveActor: chatActorFor,
    }),
    createMissionStatusTool({ status: { statusOf } }),
    // The queue enforces max_pending, ends_on and the budget hold under the write lock.
    createMissionScheduleTool({
      schedule: scheduleOverWake(runtime.enqueueWake),
      resolveMission: async (ctx) => {
        const ref = await resolveMission(ctx);
        return ref === null ? null : { missionId: ref.missionId };
      },
    }),
    // No on-demand report path exists yet: the reporter plans reports from the cadence only.
    createMissionReportTool({
      reports: { queue: async () => ({ queued: false, code: 'not_available' }) },
    }),
  ];
  return tools as Tool[];
}
