import { join } from 'node:path';
import type { AcpMissionDeps } from '@ethosagent/execution-coding-agents';
import type { GoalRunnerConfig, OnGoalEnded } from '@ethosagent/goal-runner';
import { type CodingAgentRegistry, HOST_FS_TOOLS } from '@ethosagent/mission-runner';
import type { safeFetch } from '@ethosagent/safety-network';
import type { GitBundleOf, GitExec } from '@ethosagent/tools-missions';
import type { AgentEvent, Goal, GoalOrigin, HookRegistry } from '@ethosagent/types';
import type { MissionActRuntime, MissionContained } from './compose-missions-act';
import { refuseMissionFetch } from './compose-missions-network';
import type { SandboxRuntime } from './compose-sandbox';
import { type AcpAttemptJobs, runAcpMissionAttempt } from './mission-acp-attempt';
import {
  createSandboxExecPort,
  goalOfSessionKey,
  isMissionOrigin,
  MISSION_GOAL_TOOLS,
  type MissionBoxes,
} from './mission-act-wiring';
import { FIXED_DOCKER_PATH, whichOnPath } from './mission-docker-host';
import { createBundleTransfer, seedGoalWorkspace } from './mission-git-transfer';
import {
  createHostGitExec,
  createMissionGitExec,
  type HostGit,
  type HostSpawn,
} from './mission-host-git';
import { createPlanRepoGuard, type PlanUndo } from './mission-plan-guard';
import {
  createMaterializer,
  type MaterializeResult,
  verifyRootOf,
} from './mission-verify-workspace';
import type { MissionWorkspaceMounts } from './mission-workspace-folder';
import type { MissionNetworkLookup } from './mission-workspace-network';

type RunAttempt = NonNullable<GoalRunnerConfig['runAttempt']>;
type RunPlan = NonNullable<GoalRunnerConfig['runPlan']>;

/** Appended to a boxed mission goal turn's prompt: the host file tools are not offered, the shell is. */
const BOX_NOTE =
  'Sandbox: the repository is at /workspace/repo inside your sandbox. Read and write files with the ' +
  'terminal tool (cat, sed -n, printf or tee, git); the host file tools are not available.';

/**
 * Added to a boxed ATTEMPT turn (never a planning turn, whose repo changes are undone). Static text.
 * Verification materializes only the committed HEAD (`materializeGoalCommit`), so uncommitted work
 * fails the attempt as `workspace_not_committed` (`withMissionWorkspace`). The host never commits
 * for the coder: that would be a second writer.
 */
const COMMIT_NOTE =
  'Before you finish, commit everything on the current branch: `git add -A && git commit -m "<what you did>"`. ' +
  'Verification checks only a clean, committed HEAD, so uncommitted files fail the attempt.';

/** What a version's verify goal's attempt answers instead of a model turn (`attempt`, runner `verify`). */
export const VERIFY_ONLY_ATTEMPT_TEXT =
  "Verification only: no coding turn ran and nothing was changed or committed. The runner runs this goal's locked checks on the default branch as seeded.";

/** The verify goal's attempt: no model, no tool, no usage. */
async function* verifyOnlyTurn(): AsyncGenerator<AgentEvent> {
  yield { type: 'text_delta', text: VERIFY_ONLY_ATTEMPT_TEXT };
  yield { type: 'done', text: VERIFY_ONLY_ATTEMPT_TEXT, turnCount: 0 };
}

/**
 * What the loop host needs from the mission Act path BEFORE the missions runtime exists: the ACP
 * runners and the goal runner are built first, the runtime last (`createAgentLoop`). The binding is
 * the one object they share; `composeLoopMissions` calls `bind` once the runtime exists. Until then
 * nothing resolves to a mission, a mission goal's attempt is refused (`wrapAttempt`) and a queued
 * mission ACP job throws (`acp.resolve`), both `mission_act_unbound`: never run ungated or on the
 * plain path. The background executor starts only after the bind (`build-agent-loop.ts`). Pinned by
 * `mission-act-wiring.test.ts` (including the boot order) and `mission-act-e2e.test.ts`.
 */
export interface MissionActBinding {
  /** `registerAcpJobRunners({ mission })`. */
  readonly acp: AcpMissionDeps;
  /** The registry `composeMissions` reads: ONLY the names `registerAcpJobRunners` registered with `acp`. */
  readonly codingAgents: CodingAgentRegistry;
  /** Records what `registerAcpJobRunners` returned; passes it through. */
  setCodingAgents(names: readonly string[]): readonly string[];
  /** `GoalRunnerConfig.onGoalEnded`: settles the backlog item of a mission goal; ignores every other goal. */
  readonly onGoalEnded: OnGoalEnded;
  /**
   * The goal toolset for an origin: a mission goal loses the host file tools (`HOST_FS_TOOLS`, they
   * run on the host, G1) and also gets `git_push` and `pr_open` (grant-gated).
   */
  toolset(origin: GoalOrigin | undefined, base: string[] | undefined): string[] | undefined;
  /** `GoalRunnerConfig.runAttempt`: a mission goal runs on its item's engine; every other goal runs `native`. */
  wrapAttempt(native: RunAttempt): RunAttempt;
  /**
   * `GoalRunnerConfig.runPlan`: a mission goal's planning turn gets the same box proof as its attempts
   * (ADR 0015, `containedExec`) so it can read the repo with the shell; every other goal plans as before.
   */
  wrapPlan(native: RunPlan): RunPlan;
  /**
   * `GoalRunnerConfig.verifyOnly`: true for a version's verify goal (`MissionActRuntime.isVerifyGoal`), whose
   * attempt runs no turn (`wrapAttempt`), so its tool-less attempt is not a `no_work` failure. False for every
   * other goal and before `bind`.
   */
  verifyOnly(goal: Pick<Goal, 'id' | 'origin'>): boolean;
  /** The mission box seams `composeLoopMissions` binds into the tools and the undo ports. */
  readonly boxes: MissionBoxes;
  readonly gitExec: GitExec;
  /** `GitPushDeps.bundleOf`: a branch from the session's box to the host staging repo. */
  readonly bundleOf: GitBundleOf;
  /** `GitPushDeps.stagingDirOf`: the mission's host staging repo (the `sha` push reads and pushes from it). */
  readonly stagingDirOf: (missionId: string) => string;
  /**
   * G-MSN-VERIFY: the committed HEAD of the goal's box workspace checked out on the host
   * (`createMaterializer`); `null` for a goal that is not a mission goal. Never throws.
   */
  materialize(goal: Pick<Goal, 'id'>): Promise<MaterializeResult | null>;
  /** The mission's current `workspace.network` (G-MSN-WSNET); throws before `bind` or when no charter loads. */
  workspaceNetworkOf(missionId: string): Promise<'none' | 'open'>;
  /** `contained(personalityId, 'goal:<id>:verify')`, i.e. workspace key `goal:<id>`: false before `bind`. */
  containedGoal(goal: Pick<Goal, 'id' | 'personalityId'>): boolean;
  /**
   * `GoalVerifierDeps.fetchFor`: a mission goal's `http` checks run through its mission's
   * `missionFetch`; `null` for every other goal. Before `bind` a mission goal's fetch refuses
   * everything (`mission_act_unbound`). Pinned by `mission-network-wiring.test.ts`.
   */
  httpFetchFor(goal: Pick<Goal, 'id' | 'origin'>): typeof safeFetch | null;
  /**
   * `contained(personalityId, sessionKey)` is the one answer to "does this turn's exec run in the
   * mission's box" (`containedInSandbox` over the execution posture, `composeLoopMissions`). It feeds
   * the grant gate's `exec_not_contained` backstop and `attempt`'s readmit; absent means false.
   */
  bind(
    act: MissionActRuntime,
    jobs: AcpAttemptJobs | undefined,
    contained?: MissionContained,
    /**
     * G-MSN-WSNET (review M1): what closes a mission's docker network beyond its charter (`missionNetworkRestrictionOf`).
     * `composeLoopMissions` always passes it; absent reads as "nothing restricts" (a test seam).
     */
    networkRestrictionOf?: MissionNetworkLookup['networkRestrictionOf'],
  ): void;
}

/** The tools the grant gate refuses `host_fs`; a mission goal's toolset never lists them. */
const HOST_FS: ReadonlySet<string> = new Set(HOST_FS_TOOLS);

const errorEvent = (error: string, code: string): AgentEvent => ({ type: 'error', error, code });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The planning turn's session key (`goal:<id>:plan`). */
const PLAN_KEY = /^goal:[^:]+:plan$/;
const RESOLVE_TRIES = 5;
const RESOLVE_GAP_MS = 200;

/** `createMissionActBinding`'s `hostGit`; see there. */
export interface MissionHostGitOptions {
  stateDir: string;
  bin?: string | null;
  spawn?: HostSpawn;
  verifyRoot?: string;
}

/**
 * The host side of mission git (`createHostGitExec` over `<stateDir>/missions/<id>/push-staging.git`),
 * the one factory every process that runs it uses: the loop host (`createMissionActBinding`) and the
 * CLI's standalone runtime (`createStandaloneMissions` `hostGit`, for the owner's undo and redo of a
 * push or merge). `remoteOf` is the mission's granted remote. Absent options, or no `git` on the fixed
 * PATH: every call answers `host_git_unavailable` (fail closed) and `available` is false.
 */
export function createMissionHostGit(
  opts: MissionHostGitOptions | undefined,
  remoteOf: (missionId: string) => Promise<string | undefined>,
): {
  host: HostGit;
  available: boolean;
  stagingDirOf: (missionId: string) => string;
  verifyRoot: string;
} {
  const stateDir = opts?.stateDir;
  const stagingDirOf = (missionId: string): string =>
    join(stateDir ?? '', 'missions', missionId, 'push-staging.git');
  const verifyRoot = opts?.verifyRoot ?? verifyRootOf(stateDir ?? '');
  const gitBin =
    opts === undefined
      ? null
      : opts.bin !== undefined
        ? opts.bin
        : whichOnPath('git', FIXED_DOCKER_PATH);
  if (stateDir === undefined || gitBin === null) {
    return {
      host: async () => ({ code: 126, stdout: '', stderr: 'host_git_unavailable' }),
      available: false,
      stagingDirOf,
      verifyRoot,
    };
  }
  const host = createHostGitExec({
    ...(opts?.spawn ? { spawn: opts.spawn } : {}),
    bin: gitBin,
    path: FIXED_DOCKER_PATH,
    home: join(stateDir, 'mission-git-home'),
    remoteOf,
    stagingDirOf,
    verifyRoot,
  });
  return { host, available: true, stagingDirOf, verifyRoot };
}

export function createMissionActBinding(deps: {
  sandbox: Pick<SandboxRuntime, 'managerFor'> & Partial<Pick<SandboxRuntime, 'holderOf'>>;
  /**
   * The loop's hook registry. The grant gate goes on it HERE, at construction, which is why the
   * binding is built right after the registry (`buildInfrastructure`): it is the first
   * `before_tool_call` handler. Before `bind` it answers `{}`: no mission session can run yet
   * (`wrapAttempt` refuses a mission goal until then).
   */
  hooks: Pick<HookRegistry, 'registerModifying'>;
  /** Test seam for the wait on a goal whose backlog link is not written yet. */
  resolveGapMs?: number;
  /**
   * Host-side git for the mission repo (`createHostGitExec`): `stateDir` is where each mission's
   * staging repo lives (`<stateDir>/missions/<id>/push-staging.git`). Absent, or with no `git` on the
   * fixed PATH, every `where: 'remote'` git call answers `host_git_unavailable` (fail closed).
   * `verifyRoot` (a test seam) overrides where verify checkouts go; the default is `verifyRootOf(stateDir)`,
   * a directory in the OS cache dir that is outside every state dir (H1, G-MSN-VERIFY).
   */
  hostGit?: MissionHostGitOptions;
  /**
   * G-MSN-WSFOLDER: the docker box provider's mount resolver, built before the sandbox runtime and bound
   * here once the mission runtime exists (`bind`). Absent: no mission box mounts anything.
   */
  workspaceMounts?: MissionWorkspaceMounts;
}): MissionActBinding {
  let act: MissionActRuntime | undefined;
  // Fail closed until `bind` says otherwise: nothing is contained by default.
  let contained: MissionContained = () => false;
  deps.hooks.registerModifying('before_tool_call', async (payload) =>
    act === undefined ? {} : act.gate(payload, (p, k, c) => contained(p, k, c)),
  );
  let jobs: AcpAttemptJobs | undefined;
  let names = new Set<string>();
  const bound = (): MissionActRuntime => {
    if (act === undefined) throw new Error('mission_act_unbound');
    return act;
  };
  // `turn` fixes the holder for one native turn (its lease, captured once at turn start, or none);
  // without it each exec reads the live `holderOf`.
  const boxesFor = (turn?: { lease: string | undefined }): MissionBoxes => ({
    managerFor: async (missionId) => {
      const provider = await bound().providerOf(missionId);
      if (provider === undefined) return null;
      const manager = await deps.sandbox.managerFor(provider);
      // A host with no manager for the provider (`null`) has no box: callers treat that as such.
      if (!manager) return null;
      // The seed, the plan guard and the verify reads run in the SAME box as the goal's own terminal,
      // which execs under the run lease (`holderFor`). Under the process holder they would claim the
      // row first and the lease's terminal would be refused as superseded. No lease registered
      // (`holderOf` unset or undefined): the process holder, as before.
      return {
        capabilities: manager.capabilities,
        exec: (key, cmd, o, ctx = {}) => {
          const holder = ctx.holder ?? (turn ? turn.lease : deps.sandbox.holderOf?.(key));
          return manager.exec(key, cmd, o, holder === undefined ? ctx : { ...ctx, holder });
        },
      };
    },
  });
  const boxes = boxesFor();
  const acp: AcpMissionDeps = {
    resolve: (job) => {
      if (act !== undefined) return act.missionOfGoalKey(job.parentSessionKey);
      // Unbound: a mission job must never fall to the runner's plain path (`null` means "not a mission").
      if (job.label === 'mission' || job.childSessionKey.includes(':job:mission:')) {
        throw new Error('mission_act_unbound');
      }
      return null;
    },
    canStart: (missionId, runnerName) => bound().canStart(missionId, runnerName),
    wrapGate: (inner, missionId) => bound().wrapGate(inner, missionId),
    port: createSandboxExecPort(boxes),
  };

  const gitRemoteOf = async (missionId: string): Promise<string | undefined> =>
    act === undefined ? undefined : act.gitRemoteOf(missionId);
  const { host, available, stagingDirOf, verifyRoot } = createMissionHostGit(
    deps.hostGit,
    gitRemoteOf,
  );
  // Git runs UNDER the tick's write lock (review 4: only the Think model call gives it back), each
  // call bounded by its own git timeout; see `mission-tick-lock.ts`.
  const gitExec = createMissionGitExec({ host, boxes });
  const bundleOf: GitBundleOf = available
    ? createBundleTransfer({ host, boxes, stagingDirOf })
    : async () => ({ ok: false, code: 'host_git_unavailable' });

  const earlierWorkOf = async (missionId: string, goalId: string) =>
    act?.earlierWorkOf?.(missionId, goalId);
  // Finding 13: under YOLO a failed goal's leftovers in the mission's own folder are moved out, then the seed reruns.
  const mounts = deps.workspaceMounts;
  const strand =
    mounts === undefined
      ? {}
      : {
          strandLeftovers: (
            missionId: string,
            entries: ReadonlyArray<{ status: string; path: string }>,
          ) => mounts.strandLeftovers(missionId, entries),
        };

  const materializer = createMaterializer({ host, boxes, stagingDirOf, verifyRoot, bundleOf });
  const materialize = async (goal: Pick<Goal, 'id'>): Promise<MaterializeResult | null> => {
    const mission = act?.missionOfGoalKey(`goal:${goal.id}`) ?? null;
    if (mission === null) return null;
    // H2: `autoLock` and `captureBaseline` materialize BEFORE the first attempt seeds the box, so seed
    // here first (idempotent, a no-op for a mission with no box) or a fresh box has no repo/HEAD yet.
    // Only a native goal works in the box repo (`attempt` seeds the same ones); an ACP goal is never seeded here.
    const runner = await act?.runnerFor(goal.id);
    if (runner?.kind === 'native' || runner?.kind === 'verify') {
      const seeded = await seedGoalWorkspace(
        { host, boxes, remoteOf: gitRemoteOf, stagingDirOf, earlierWorkOf, ...strand },
        { missionId: mission.missionId, workspaceKey: `goal:${mission.goalId}` },
      );
      if (!seeded.ok) return { ok: false, code: 'seed_failed' };
    }
    return materializer({ missionId: mission.missionId, goalId: mission.goalId });
  };

  type Resolved = NonNullable<Awaited<ReturnType<MissionActRuntime['runnerFor']>>>;

  /** The runner of the mission goal a session key belongs to, or the error event to yield. */
  async function resolveRunner(
    runtime: MissionActRuntime,
    goalId: string | null,
  ): Promise<Resolved | AgentEvent> {
    let runner = goalId === null ? null : await runtime.runnerFor(goalId);
    // The bridge writes the goal's backlog link right after the goal; give a fast start a moment.
    for (let i = 1; runner === null && goalId !== null && i < RESOLVE_TRIES; i++) {
      await sleep(deps.resolveGapMs ?? RESOLVE_GAP_MS);
      runner = await runtime.runnerFor(goalId);
    }
    return (
      runner ??
      errorEvent('this goal is a mission goal but no mission resolves', 'unresolved_session')
    );
  }

  /**
   * A native mission goal turn (an attempt or the planning turn): works in /workspace/repo of its
   * box, so seed it from the host before the turn runs (a no-op for a mission with no box or a repo
   * already there); fail closed. When the exec is in the box, set the readmit proof and tell the
   * model where the repo is, since the host file tools are not offered.
   */
  async function* nativeTurn<O extends { personalityId?: string; containedExec?: true }>(
    runtime: MissionActRuntime,
    native: (sessionKey: string, firstMessage: string, o: O) => AsyncGenerator<AgentEvent>,
    goalId: string | null,
    [sessionKey, firstMessage, o]: [string, string, O],
  ): AsyncGenerator<AgentEvent> {
    const mission = goalId === null ? null : runtime.missionOfGoalKey(`goal:${goalId}`);
    // M1: this turn's seed, snapshot and undo exec under the lease held when the turn started, even
    // if a resumed run registers another meanwhile (pinned by `mission-lease-holder.test.ts`).
    const turnBoxes = boxesFor({ lease: deps.sandbox.holderOf?.(`goal:${goalId}`) });
    if (mission !== null) {
      const seeded = await seedGoalWorkspace(
        {
          host,
          boxes: turnBoxes,
          remoteOf: gitRemoteOf,
          stagingDirOf,
          earlierWorkOf,
          ...strand,
        },
        { missionId: mission.missionId, workspaceKey: `goal:${mission.goalId}` },
      );
      if (!seeded.ok) {
        yield errorEvent(seeded.error, 'mission_seed_failed');
        return;
      }
      // Files the default excludes kept out of the repo (`DEFAULT_EXCLUDES`): the owner sees them in the goal's output.
      if (seeded.excluded !== undefined) {
        yield {
          type: 'text_delta',
          text: `These files were kept out of the repo (secrets and dependency folders): ${seeded.excluded.join(', ')}\n`,
        };
      }
    }
    // ADR 0015 (G-MSN-EXEC): the ONE setter of `containedExec` (for an attempt and a plan alike).
    // `runnerFor` proved the goal's origin is mission:<id> and the runner is native; the box must
    // also be where exec runs. Core re-checks the audience, key and memory gate
    // (`admitsMissionContainedExec`) and the grant gate re-asks per call (`exec_not_contained`).
    if (!contained(o.personalityId, sessionKey)) {
      // The caller's `o` must not carry a `containedExec` this branch did not set.
      yield* native(sessionKey, firstMessage, { ...o, containedExec: undefined });
      return;
    }
    const turn = (): AsyncGenerator<AgentEvent> =>
      native(
        sessionKey,
        `${firstMessage}\n\n${BOX_NOTE}${PLAN_KEY.test(sessionKey) ? '' : ` ${COMMIT_NOTE}`}`,
        { ...o, containedExec: true },
      );
    // A planning turn runs in the box repo BEFORE the verifier's baseline: whatever it changed is
    // undone afterwards (`createPlanRepoGuard`, G-MSN-EXEC), or the turn fails closed.
    if (mission === null || !PLAN_KEY.test(sessionKey)) {
      yield* turn();
      return;
    }
    const key = `goal:${mission.goalId}`;
    const planGuard = createPlanRepoGuard(turnBoxes);
    const before = await planGuard.snapshot(mission.missionId, key);
    if (before === null) {
      yield errorEvent('the box repo could not be read before planning', 'mission_plan_unreadable');
      return;
    }
    let undone: PlanUndo = { changed: false, ok: true, headMoved: false, dirty: false };
    try {
      yield* turn();
    } finally {
      undone = await planGuard.undo(mission.missionId, key, before);
      if (undone.changed) {
        runtime.noteFyi(mission.missionId, {
          code: undone.ok ? 'plan_changes_undone' : 'plan_undo_failed',
          title: undone.ok
            ? 'planning changed the code; the change was undone'
            : 'planning changed the code and the change could not be undone',
          goalId: mission.goalId,
          headMoved: undone.headMoved,
          dirty: undone.dirty,
        });
      }
    }
    if (!undone.ok) {
      yield errorEvent(
        'the planning turn changed the repo and it could not be reset',
        'mission_plan_undo_failed',
      );
    }
  }

  async function* plan(native: RunPlan, args: Parameters<RunPlan>): AsyncGenerator<AgentEvent> {
    if (act === undefined) {
      yield errorEvent('the mission runtime is not up yet', 'mission_act_unbound');
      return;
    }
    const goalId = goalOfSessionKey(args[0]);
    const runner = await resolveRunner(act, goalId);
    if ('type' in runner) {
      yield runner;
      return;
    }
    // An ACP goal still plans on the native loop, untouched: its attempt runs elsewhere. A verify goal
    // plans (drafts its checks) in the box like a native one.
    if (runner.kind === 'acp') {
      yield* native(...args);
      return;
    }
    yield* nativeTurn(act, native, goalId, args);
  }

  async function* attempt(
    native: RunAttempt,
    args: Parameters<RunAttempt>,
  ): AsyncGenerator<AgentEvent> {
    const [sessionKey, firstMessage, o] = args;
    if (act === undefined) {
      yield errorEvent('the mission runtime is not up yet', 'mission_act_unbound');
      return;
    }
    const goalId = goalOfSessionKey(sessionKey);
    const runner = await resolveRunner(act, goalId);
    if ('type' in runner) {
      yield runner;
      return;
    }
    if (runner.kind === 'native') {
      yield* nativeTurn(act, native, goalId, args);
      return;
    }
    // A version's verify goal: the box is seeded as for any native turn, then NO model turn runs, so
    // nothing codes or commits; the verifier runs the locked checks on the seeded head.
    if (runner.kind === 'verify') {
      yield* nativeTurn(act, verifyOnlyTurn, goalId, args);
      return;
    }
    if (jobs === undefined) {
      yield errorEvent('background jobs are not available for the coding agent', 'acp_no_jobs');
      return;
    }
    yield* runAcpMissionAttempt({
      jobs,
      agent: runner.agent,
      sessionKey,
      prompt: firstMessage,
      personalityId: o.personalityId,
      abortSignal: o.abortSignal,
    });
  }

  return {
    acp,
    codingAgents: { has: (name) => names.has(name) },
    setCodingAgents: (registered) => {
      names = new Set(registered);
      return registered;
    },
    onGoalEnded: (goal, status, level) => {
      // The ledger opens only for a mission's goal; before bind there is nothing to settle.
      act?.onGoalEnded(goal, status, level);
    },
    toolset: (origin, base) =>
      isMissionOrigin(origin) && base
        ? [...new Set([...base.filter((t) => !HOST_FS.has(t)), ...MISSION_GOAL_TOOLS])]
        : base,
    wrapAttempt:
      (native) =>
      (...args) =>
        isMissionOrigin(args[2].origin) ? attempt(native, args) : native(...args),
    wrapPlan:
      (native) =>
      (...args) =>
        isMissionOrigin(args[2].origin) ? plan(native, args) : native(...args),
    verifyOnly: (goal) => {
      if (act === undefined || !isMissionOrigin(goal.origin)) return false;
      try {
        return act.isVerifyGoal(goal.id);
      } catch {
        // An unreadable ledger proves nothing: the goal keeps the normal no-work rule.
        return false;
      }
    },
    boxes,
    gitExec,
    bundleOf,
    stagingDirOf,
    materialize,
    workspaceNetworkOf: async (missionId) => {
      if (act === undefined)
        throw new Error('mission_act_unbound: the mission runtime is not up yet');
      return act.workspaceNetworkOf(missionId);
    },
    // A goal-turn session key (`goal:<id>:<turn>`), so `deriveWorkspaceKey` answers `goal:<id>`
    // (kind `goals`), the key the goal's own turns exec under. A bare `goal:<id>` reads as the chat
    // session `session:goal:<id>`. Pinned by mission-contained-goal.test.ts.
    containedGoal: (goal) => contained(goal.personalityId, `goal:${goal.id}:verify`),
    httpFetchFor: (goal) => {
      if (!isMissionOrigin(goal.origin)) return null;
      // Resolved per request, so a goal locked before `bind` is served by the runtime once it exists.
      return (url, opts) =>
        (
          act?.network.httpFetchFor(goal) ??
          refuseMissionFetch('mission_act_unbound: the mission runtime is not up yet')
        )(url, opts);
    },
    bind: (runtime, backgroundJobs, containedIn, networkRestrictionOf) => {
      act = runtime;
      deps.workspaceMounts?.bind({
        missionOfGoalKey: (key) => runtime.missionOfGoalKey(key),
        workspaceFolderOf: (missionId) => runtime.workspaceFolderOf(missionId),
        strandWindowsOf: (missionId) => runtime.strandWindowsOf(missionId),
        noteFyi: (missionId, payload) => runtime.noteFyi(missionId, payload),
        workspaceNetworkOf: (missionId) => runtime.workspaceNetworkOf(missionId),
        networkRestrictionOf: networkRestrictionOf ?? (async () => undefined),
      });
      jobs = backgroundJobs;
      contained = containedIn ?? (() => false);
    },
  };
}
