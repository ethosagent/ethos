import type { AcpGatePolicy } from '@ethosagent/execution-coding-agents';
import {
  ActBridge,
  type ActBridgeDeps,
  BUILTIN_CODING_AGENT,
  type CodingAgentRegistry,
  createMissionCanStart,
  createMissionGrantGate,
  createOnGoalEnded,
  type DiagnoseModel,
  type DiagnosePort,
  isClassPaused,
  isVersionVerifyItem,
  MissionActGuard,
  MissionActionLedger,
  type MissionAudit,
  MissionAutoDecider,
  type MissionBriefAdoptPort,
  MissionBudget,
  type MissionCharterService,
  type MissionDecisionService,
  type MissionGoalPort,
  type MissionGoalRunner,
  type MissionPosturePorts,
  type MissionStateMachine,
  type RedoPorts,
  resolveMissionCodingAgent,
  type UndoPorts,
  workspaceNetworkOf,
  yoloActive,
} from '@ethosagent/mission-runner';
import {
  createDeployUndoPort,
  createGitMergeProbe,
  createGitMergeRedoPort,
  createGitMergeUndoPort,
  createGitPushRedoPort,
  createGitPushUndoPort,
  createPrMergeProbe,
  createPrMergeUndoPort,
  createPrOpenUndoPort,
  createRepoCreateProbe,
  createRepoCreateUndoPort,
  createServiceCreateUndoPort,
  type GitExec,
  type GitHubTokenPort,
} from '@ethosagent/tools-missions';
import type {
  BacklogItem,
  BeforeToolCallPayload,
  BeforeToolCallResult,
  Constitution,
  CreateGoalInput,
  Goal,
  GoalStore,
  Mission,
  MissionBudgetCaps,
  MissionCharter,
  MissionLedgerStore,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { createMarketProgress } from './compose-missions-market';
import { createMissionNetwork, type MissionNetwork } from './compose-missions-network';
import type { ComposeMissionsDeps } from './compose-missions-types';
import type { MissionAsk } from './danger-predicate';
import {
  ACP_TOOL_META,
  createMissionSessionResolver,
  isMissionOrigin,
  MISSION_TOOL_META,
  type MissionHostPorts,
  missionTagOf,
  UNBOUND_DEPLOY,
  UNBOUND_SERVICES,
} from './mission-act-wiring';
import { tickLockState } from './mission-tick-lock';
import { type StrandWindow, strandWindowOf } from './mission-workspace-folder';
import { createMissionAcpWrap } from './register-acp-job-runners';

/** Goal statuses whose work never landed and never will: a failed goal's leftovers are what finding 13 moves out. */
const ABANDONED: ReadonlySet<string> = new Set(['failed', 'exhausted', 'cancelled', 'interrupted']);

/** The `goal_id` of a mission event's payload, or undefined (an unreadable payload names none). */
function goalIdOf(payloadJson: string): string | undefined {
  try {
    const p: unknown = JSON.parse(payloadJson);
    const id = typeof p === 'object' && p !== null ? Reflect.get(p, 'goal_id') : undefined;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined; // An unreadable payload names no goal.
  }
}

// The Act half of `composeMissions` (Task 2.5c): the pieces that need the opened ledger (`buildActParts`,
// called from `build()`) and the facade the loop host registers before any ledger is opened
// (`createMissionActRuntime`).

/** The goal user id of the owner (what the web and the CLI create goals under). */
export const OWNER_GOAL_USER_ID = 'default-user';

/** A `GitHubTokenPort` with no credential: `pr_open` answers `no_github_credential` (plan H1 is open). */
export const UNBOUND_GITHUB_TOKENS: GitHubTokenPort = { tokenFor: async () => null };

export interface ActPartsDeps {
  /** The raw ledger store handle: the action ledger needs the transaction `audit` shares. */
  store: MissionLedgerStore;
  view: MissionStoreNoUpdate;
  audit: MissionAudit;
  machine: MissionStateMachine;
  charters: MissionCharterService;
  constitution: () => Promise<Constitution>;
  defaultSandboxProvider: () => Promise<string | undefined>;
  posture?: (
    mission: Mission,
    charter: MissionCharter,
  ) => Promise<{ ok: true } | { ok: false; code: string }>;
  codingAgents?: CodingAgentRegistry;
  briefs: MissionBriefAdoptPort;
  goals: MissionGoalPort;
  estimateUsd: (item: BacklogItem, charter?: MissionCharter) => number;
  /** A goal's status, verification level and checked commit; the bridge's `waiting_earlier_item` rule (`ActBridgeDeps.goalWorkOf`). */
  goalWorkOf?: ActBridgeDeps['goalWorkOf'];
  /** A goal's latest draft is strong under the current rule (`ActBridgeDeps.draftStrongNow`). */
  draftStrongNow?: ActBridgeDeps['draftStrongNow'];
  /**
   * The failure diagnosis's goal reads and alert path (plan D1, `diagnoseDepsOf`). Absent (tests that build
   * no real goal store): no goal is found, so a failed item is diagnosed `unknown` and blocks, never a blind retry.
   */
  diagnose?: ActBridgeDeps['diagnose'];
  onStale: (missionId: string, code: string) => void;
  tokens: GitHubTokenPort;
  gitExec: GitExec | undefined;
  /** The L2/L3 host ports; absent fields are `UNBOUND_*` (`mission-act-wiring.ts`). */
  ports?: MissionHostPorts | undefined;
  now?: () => Date;
  timeZone?: () => string;
  maxAvailableLevel?: number;
}

export interface ActParts {
  guard: MissionActGuard;
  ledger: MissionActionLedger;
  /** The one budget over the ledger's handle; the wake queue reserves through it. */
  budget: MissionBudget;
  /** The constitution the parts read per call (`ActPartsDeps.constitution`). */
  constitution: () => Promise<Constitution>;
  /** Absent when no coding agents registry is wired: nothing can be adopted into a goal. */
  bridge: ActBridge | undefined;
  onGoalEnded: ReturnType<typeof createOnGoalEnded>;
  /**
   * Binds the failure diagnosis's model fallback (plan D2) once the Think parts exist (`buildThinkParts`, which
   * builds the port over the Think loop); the bridge then reserves from this `budget` before each call. Unbound
   * (no Think loop): no model call, an unmatched failure stays `unknown`.
   */
  bindDiagnoseModel: (port: DiagnosePort) => void;
}

/** The caps `MissionBudget` and the bridge read: the charter's spend grant and the constitution's ceiling. */
export async function capsOf(
  charters: Pick<MissionCharterService, 'load'>,
  constitution: () => Promise<Constitution>,
  missionId: string,
): Promise<MissionBudgetCaps> {
  const spend = (await charters.load(missionId))?.grant.spend;
  const ceiling = (await constitution()).missions?.maxUsdPerDay;
  return {
    dayUsd: spend?.usd_per_day ?? 0,
    ...(spend?.usd_total !== undefined ? { totalUsd: spend.usd_total } : {}),
    ...(spend?.one_off_max_usd !== undefined ? { oneOffMaxUsd: spend.one_off_max_usd } : {}),
    ...(ceiling !== undefined ? { globalDayUsd: ceiling } : {}),
  };
}

/**
 * The bridge's failure diagnosis (plan D1): read only over the goal store (`get`, `getEvents`), and the
 * mission's question service, read lazily (`questions()`, built after the act parts) so a diagnosis alerts
 * through the one `MissionDecisionService.ask` (an FYI under YOLO, an owner question in standard mode).
 */
export function diagnoseDepsOf(
  goalStore: Pick<ComposeMissionsDeps['goalStore'], 'get' | 'getEvents'> &
    Partial<Pick<ComposeMissionsDeps['goalStore'], 'getAttempts'>>,
  questions: () => Pick<MissionDecisionService, 'ask'> | undefined,
): ActBridgeDeps['diagnose'] {
  const { getAttempts } = goalStore;
  return {
    reads: {
      goal: (id) => goalStore.get(id),
      events: (id) => goalStore.getEvents(id),
      // A version's verify goal names its failing checks here (`failingChecks`, act/version-fix.ts).
      ...(getAttempts !== undefined ? { attempts: (id) => getAttempts.call(goalStore, id) } : {}),
    },
    ask: async (input) => questions()?.ask(input),
  };
}

/** Builds the guard, the ledger (with the `pr_open` and `git_push` undo ports) and the bridge over an opened store. */
export function buildActParts(d: ActPartsDeps): ActParts {
  let diagnoseModel: DiagnoseModel | undefined;
  const guard = new MissionActGuard({
    store: d.view,
    charters: d.charters,
    constitution: d.constitution,
    defaultSandboxProvider: d.defaultSandboxProvider,
    ...(d.posture ? { posture: d.posture } : {}),
    onStale: d.onStale,
    ...(d.now ? { now: d.now } : {}),
    ...(d.timeZone ? { timeZone: d.timeZone } : {}),
    ...(d.maxAvailableLevel !== undefined ? { maxAvailableLevel: d.maxAvailableLevel } : {}),
  });
  const gh = { tokens: d.tokens, ...(d.ports?.githubNet ? { net: d.ports.githubNet } : {}) };
  const undoPorts: UndoPorts = {
    pr_open: createPrOpenUndoPort(gh),
    // Opens a revert PR (never merges it); the SAME token port the `pr_merge` tool uses.
    pr_merge: createPrMergeUndoPort(gh),
    // The deploy undo IS the rollback: `deploy` and `rollback` are bound to the SAME host ports
    // (`compose-loop-missions.ts`): bound by `bindLocalDeployPorts` for a `docker` sandbox provider,
    // otherwise it answers `no_docker_host` or `no_deploy_credential` (pinned by
    // mission-merge-deploy-ports.test.ts).
    deploy: createDeployUndoPort({
      ...UNBOUND_DEPLOY,
      ...d.ports?.deploy,
      actions: (missionId) => d.view.listActions(missionId),
    }),
    repo_create: createRepoCreateUndoPort(gh),
    // The SAME provider binding the `service_create` tool uses (`compose-loop-missions.ts`): unbound
    // today, so an undo answers `no_service_provider` (pinned by `mission-l4-wiring.test.ts`).
    service_create: createServiceCreateUndoPort({ services: UNBOUND_SERVICES }),
    ...(d.gitExec
      ? {
          git_push: createGitPushUndoPort(d.gitExec),
          git_merge: createGitMergeUndoPort(d.gitExec),
        }
      : {}),
  };
  // One budget over the SAME raw handle the audit writes through: the charter's spend grant and the
  // constitution's `missions.maxUsdPerDay` (absent: `no_global_ceiling`, fail closed) are its caps.
  const budget = new MissionBudget({
    store: d.store,
    audit: d.audit,
    caps: (missionId) => capsOf(d.charters, d.constitution, missionId),
    // The budget market (D18): each active mission's day cap is its progress-per-dollar share of
    // `missions.maxUsdPerDay` (`compose-missions-many.test.ts`, "the budget market is wired ...").
    market: { progress: createMarketProgress(d.view, () => (d.now?.() ?? new Date()).getTime()) },
  });
  // One goal-ended handler: the goal runner's notifier and the bridge's reconciler (`healEndedGoals`) share it.
  const onGoalEnded = createOnGoalEnded({ store: d.view, machine: d.machine, budget });
  // The owner's redo of an undone push or merge (`MissionActionLedger.redo`, owner-only): only while
  // the goal's verifiedSha is still the recorded sha, read from the goal store here.
  const verifiedShaOf = (goalId: string) => d.goalWorkOf?.(goalId)?.verifiedSha ?? null;
  const redoPorts: RedoPorts = d.gitExec
    ? {
        git_push: createGitPushRedoPort({
          exec: d.gitExec,
          verifiedShaOf,
          ...(d.ports?.stagingDirOf ? { stagingDirOf: d.ports.stagingDirOf } : {}),
        }),
        git_merge: createGitMergeRedoPort({ exec: d.gitExec, verifiedShaOf }),
      }
    : {};
  const ledger = new MissionActionLedger({
    store: d.store,
    audit: d.audit,
    budget,
    undoPorts,
    redoPorts,
    probes: {
      repo_create: createRepoCreateProbe(gh),
      pr_merge: createPrMergeProbe(gh),
      ...(d.gitExec ? { git_merge: createGitMergeProbe(d.gitExec) } : {}),
    },
    guard: async (missionId) => {
      const r = await guard.check(missionId);
      return r.ok ? { ok: true } : { ok: false, code: r.code };
    },
  });
  const bridge = d.codingAgents
    ? new ActBridge({
        store: d.view,
        audit: d.audit,
        machine: d.machine,
        briefs: d.briefs,
        goals: d.goals,
        // The model fallback (plan D2) is read per diagnosis: `bindDiagnoseModel` sets it once the Think parts exist.
        diagnose: {
          ...(d.diagnose ?? {
            reads: { goal: () => null, events: () => [] },
            ask: async () => undefined,
          }),
          model: () => diagnoseModel,
        },
        budget,
        constitution: d.constitution,
        caps: (missionId) => capsOf(d.charters, d.constitution, missionId),
        estimateUsd: d.estimateUsd,
        codingAgents: d.codingAgents,
        ownerUserId: () => OWNER_GOAL_USER_ID,
        ...(d.goalWorkOf
          ? {
              goalWorkOf: d.goalWorkOf,
              onGoalEnded,
              // Same rule as `providerOf` below: no provider, or `local`, is the host: no box, nothing to wait for.
              hasBox: async (charter: MissionCharter) => {
                const provider = charter.workspace?.provider ?? (await d.defaultSandboxProvider());
                return provider !== undefined && provider !== 'local';
              },
            }
          : {}),
        ...(d.draftStrongNow ? { draftStrongNow: d.draftStrongNow } : {}),
      })
    : undefined;
  return {
    guard,
    ledger,
    budget,
    constitution: d.constitution,
    bridge,
    onGoalEnded,
    bindDiagnoseModel: (port) => {
      diagnoseModel = { port, budget, tickLock: tickLockState };
    },
  };
}

/** Goal statuses that never run again (`interrupted` resumes; review and approval still settle). */
const ENDED_GOAL: ReadonlySet<string> = new Set(['completed', 'exhausted', 'failed', 'cancelled']);
/** Ended keys `createMissionGoalPort` skips past before it refuses the start. */
const ENDED_KEY_SKIPS = 8;

/**
 * The mission goal port over the goal store (`MissionGoalPort`'s contract): the goal belongs to the
 * owner's user id, carries `origin` `mission:<id>`, and is keyed to its backlog item through
 * `sourceSession` (`backlog:<itemId>`), which is what makes `create` idempotent across hosts: an open
 * goal already keyed to the item is returned instead of a second one; a key whose goal already ended is
 * skipped for the next (`ENDED_GOAL`, pinned by `mission-goal-port.test.ts`). The runner and the
 * workspace key are NOT stored on the goal: `MissionActRuntime.runnerFor` derives the engine from the
 * item at attempt time, and the mission box is keyed `mission:<id>`. After the goal exists it is
 * STARTED through `startGoal` (`GoalRunner.startGoal`, late-bound by the loop host): a created goal
 * nobody starts sits `running` until `recoverOrphans` marks it interrupted. Starting a goal that is
 * already running, or no longer `running`, is a no-op, so the dedupe path starts it too and a retry
 * after a crash between create and start recovers. Pinned by `mission-act-review-fixes.test.ts`.
 */
export function createMissionGoalPort(
  goalStore: {
    create(input: CreateGoalInput): { id: string };
    list: GoalStore['list'];
    findBySourceSession?: GoalStore['findBySourceSession'];
  },
  personalityOf: (missionId: string) => string,
  startGoal: (goalId: string) => Promise<void>,
): MissionGoalPort {
  return {
    create: async (input) => {
      // A retried item (`attempt` 1 and up) is a new goal; the first one keeps the bare key. A key whose goal
      // already ENDED is never handed back for a start (that goal would be linked and reported ended again): the
      // next key is tried, at most `ENDED_KEY_SKIPS` times. A goal created but never linked cannot resolve its
      // mission and fails at once, so an ended goal is never a start's useful answer.
      let sourceSession = '';
      let existing: { id: string; status: string } | undefined;
      const first = input.attempt ?? 0;
      for (let n = first; n <= first + ENDED_KEY_SKIPS; n++) {
        sourceSession = `backlog:${input.backlogItemId}${n > 0 ? `:retry${n}` : ''}`;
        // One query where the store has it; a store without it (a test double) is scanned.
        const key = sourceSession;
        existing =
          (goalStore.findBySourceSession
            ? goalStore.findBySourceSession(input.origin, key)
            : goalStore
                .list({ userId: input.userId })
                .find((g) => g.origin === input.origin && g.sourceSession === key)) ?? undefined;
        if (existing === undefined || !ENDED_GOAL.has(existing.status)) break;
      }
      if (existing !== undefined && ENDED_GOAL.has(existing.status)) {
        throw new Error(
          `goal_keys_ended: the last ${ENDED_KEY_SKIPS + 1} goals keyed to ${input.backlogItemId} all ended`,
        );
      }
      if (existing) {
        await startGoal(existing.id);
        return { id: existing.id };
      }
      const goal = goalStore.create({
        userId: input.userId,
        personalityId: personalityOf(input.missionId),
        origin: input.origin,
        sourceSession,
        title: input.title,
        goalText: input.bodyMd,
        maxCostUsd: input.maxCostUsd,
        ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      });
      await startGoal(goal.id);
      return { id: goal.id };
    },
  };
}

const KEY_CACHE_MAX = 500;

/**
 * Does the exec of a turn of `personalityId` on session `sessionKey` run in the mission's box? Production:
 * `containedInSandbox` over the personality's execution posture (`composeLoopMissions`). Anything
 * else, including no answer, is "not contained".
 */
export type MissionContained = (
  personalityId: string | undefined,
  sessionKey: string,
  ctx?: MissionContainedCtx,
) => boolean;

/** The `ToolContext` fields `deriveWorkspaceKey` reads beside `sessionKey` (a delegated child's root, a job). */
export interface MissionContainedCtx {
  rootSessionKey?: string;
  jobId?: string;
}

const CHILD_SEGMENT = /:(sub|moa|mesh|job):/;

/**
 * What a tool's `ctx` would carry for a delegated child session key (`<root>:sub:...`, `:moa:`,
 * `:mesh:`, `:job:` from tools-delegation), so the gate derives the SAME workspace key the tool does
 * (`deriveWorkspaceKey`) for a child that carries `rootSessionKey` (see the limitation below for `:sub:` /
 * `:moa:`): such a child runs in its root's box; a `:job:` child is
 * a job (`jobId`; only its `job:` prefix decides the workload, so a placeholder id is enough).
 * `undefined` for a key that is not a child. The payload of `before_tool_call` carries neither field.
 * Limitation: `runSubAgent` (tools-delegation) never passes `rootSessionKey`, so a REAL `:sub:` /
 * `:moa:` child resolves `session:<childKey>` (its own workspace, not its root's box) and the tool
 * runs there; this derivation answers the root's key instead. Not changed here (runSubAgent's
 * workspace behaviour is out of scope); the gate's reading of a `:sub:` child is the root's.
 */
export function childContainedCtx(sessionKey: string): MissionContainedCtx | undefined {
  const m = CHILD_SEGMENT.exec(sessionKey);
  if (m === null) return undefined;
  // A job anywhere in the key is a job (`...:sub:x:job:y`); the root is the prefix before the FIRST child segment.
  const rootSessionKey = sessionKey.slice(0, m.index);
  return sessionKey.includes(':job:') ? { rootSessionKey, jobId: 'child' } : { rootSessionKey };
}

export interface MissionActRuntime {
  /**
   * The grant gate, for `before_tool_call`. Register it FIRST on a loop that can run mission turns.
   * `contained` answers the gate's `exec_not_contained` backstop (`CONTAINED_EXEC_TOOLS`); absent,
   * the four exec tools are refused: nothing is contained by default.
   */
  gate(payload: BeforeToolCallPayload, contained?: MissionContained): Promise<BeforeToolCallResult>;
  /** `MissionAutoDecider.answer`: the `missionAsk` seam of `wireUnattendedApprovalGate` on mission loops only. */
  missionAsk: MissionAsk;
  /** `MissionAutoDecider.reviewerDenied`: the `onSmartDeny` seam. */
  onSmartDeny(payload: BeforeToolCallPayload, reason: string): Promise<void>;
  /** The mission a session key belongs to (`null`: none; throws `UnresolvedSessionError`). */
  missionOfKey(sessionKey: string): Promise<string | null>;
  /** The mission and goal of an ACP job's parent session key (`goal:<id>:<n>`), or `null`. Sync read. */
  missionOfGoalKey(sessionKey: string): { missionId: string; goalId: string } | null;
  canStart(
    missionId: string,
    runnerName: string,
  ): Promise<{ ok: true } | { ok: false; code: string }>;
  wrapGate(inner: AcpGatePolicy, missionId: string): AcpGatePolicy;
  /** The sandbox provider the mission's box runs on; `undefined` for none or the host. */
  providerOf(missionId: string): Promise<string | undefined>;
  /** The mission's granted git remote (`charter.grant.git.remote`, `~` expanded); `undefined` for none. */
  gitRemoteOf(missionId: string): Promise<string | undefined>;
  /** The mission's `charter.workspace.folder` (as written) and granted git remote; `undefined` for no folder (G-MSN-WSFOLDER). */
  workspaceFolderOf(
    missionId: string,
  ): Promise<{ folder: string; gitRemote?: string | undefined } | undefined>;
  /** The mission's current `workspace.network` (`'open'` when the charter says nothing); throws when no charter loads (G-MSN-WSNET). */
  workspaceNetworkOf(missionId: string): Promise<'none' | 'open'>;
  /**
   * Which engine runs a mission goal: derived from its backlog item and the charter. `null`: no item
   * resolves, or the goal's own origin is not `mission:<that item's mission>`.
   */
  runnerFor(goalId: string): Promise<MissionGoalRunner | null>;
  /** Sync: the goal is a version's verify goal of its own mission (`runnerFor` answers `verify`). */
  isVerifyGoal(goalId: string): boolean;
  /**
   * The latest earlier-rank done code item's goal and checked commit (`verifiedSha`), for the seed's
   * "build on earlier unlanded work" base (`seedGoalWorkspace`); `undefined` when there is none.
   */
  earlierWorkOf(
    missionId: string,
    goalId: string,
  ): Promise<{ goalId: string; sha: string } | undefined>;
  /** One `fyi` event (actor `system`) on the mission's timeline, e.g. a planning turn's change was undone. */
  noteFyi(missionId: string, payload: Record<string, unknown>): void;
  /**
   * Finding 13: whether YOLO is active (`yoloActive`) and when the mission's own goals that ended without their work
   * (`failed`, `exhausted`, `cancelled`, `interrupted`) ran, for `strandLeftoverFiles`. `undefined`: no such mission.
   */
  strandWindowsOf(
    missionId: string,
  ): Promise<{ yolo: boolean; windows: StrandWindow[] } | undefined>;
  /** The action ledger (`pr_open`, `git_push`), opened on first use. */
  ledger: Pick<MissionActionLedger, 'run'>;
  /** The one `MissionBudget` (`ActParts.budget`), opened on first use: a paid `service_create` holds through it. */
  budget: Pick<MissionBudget, 'reserve'>;
  /** The Act-side `onGoalEnded` for `GoalRunnerConfig`; ignores goals that are not a mission's. */
  onGoalEnded: ReturnType<typeof createOnGoalEnded>;
  /** `missionFetch` per mission (`createMissionNetwork`): the watcher `fetchFn` and the `http` check fetch. */
  network: MissionNetwork;
}

export interface ActRuntimeDeps {
  /** The opened ledger and its pieces; throws `missions_disposed`. */
  built(): {
    view: MissionStoreNoUpdate;
    audit: MissionAudit;
    charters: MissionCharterService;
    act: ActParts;
    questions: MissionDecisionService;
  };
  inert(): Promise<boolean>;
  constitution: () => Promise<Constitution>;
  sessionKeyOf(sessionId: string): Promise<string | null>;
  goalStore: {
    get(
      id: string,
    ):
      | (Pick<Goal, 'origin'> &
          Partial<Pick<Goal, 'verifiedSha' | 'status' | 'startedAt' | 'completedAt'>>)
      | null;
    /** A goal's event stream; `strandWindowOf` bounds an abandoned goal's run by it. Absent: start and end stamps only. */
    getEvents?(goalId: string): ReadonlyArray<{ createdAt: number }>;
  };
  codingAgents: CodingAgentRegistry | undefined;
  posture: MissionPosturePorts | undefined;
  defaultSandboxProvider: (() => Promise<string | undefined>) | undefined;
  /**
   * Called after a mission goal ended `completed` and its item was settled (`MissionsRuntime.landNow`), so its
   * verified commit lands without waiting for the tick. Fire and forget: it never throws into the goal runner.
   */
  onGoalCompleted?: (missionId: string) => void;
}

/**
 * What the loop host gets before any ledger is opened. Every function opens the ledger lazily and
 * only for a session that is a mission's (`missionTagOf`); the grant gate and the decider are built
 * over it once, with the SAME resolver, guard, tool table and audit, so they cannot disagree.
 * Enforcer of "the gate and the decider share one resolver": this function; pinned by
 * `mission-act-e2e.test.ts` (g).
 */
export function createMissionActRuntime(d: ActRuntimeDeps): MissionActRuntime {
  // A session's key never changes, so a hit is safe; the map is an LRU of `KEY_CACHE_MAX` entries
  // (a long-lived gateway sees unbounded session ids). Pinned by `mission-act-review-fixes.test.ts`.
  const keys = new Map<string, string>();
  const sessionKeyOf = async (sessionId: string): Promise<string | null> => {
    const known = keys.get(sessionId);
    if (known !== undefined) {
      keys.delete(sessionId);
      keys.set(sessionId, known);
      return known;
    }
    const key = await d.sessionKeyOf(sessionId);
    if (key !== null) {
      keys.set(sessionId, key);
      if (keys.size > KEY_CACHE_MAX) {
        const oldest = keys.keys().next().value;
        if (oldest !== undefined) keys.delete(oldest);
      }
    }
    return key;
  };
  const resolverDeps = {
    goal: (id: string) => d.goalStore.get(id),
    inert: () => d.inert(),
    view: () => d.built().view,
  };
  const resolveKey = createMissionSessionResolver({
    ...resolverDeps,
    sessionKeyOf: async (k) => k,
  });
  const sessionMission = createMissionSessionResolver({ ...resolverDeps, sessionKeyOf });
  const guard = { check: (missionId: string) => d.built().act.guard.check(missionId) };
  const audit = { append: (e: Parameters<MissionAudit['append']>[0]) => d.built().audit.append(e) };
  // `paused`: a class the circuit breaker paused is refused `class_paused_by_breaker` (Task 3.3); the
  // ACP wrap below gets the same dependency, so a coding agent's call is refused the same way.
  // Limitation: a `terminal` call that runs `docker compose up` is class `workspace`, not `deploy`, so a
  // deploy pause does not stop it, the same tripwire limit as the grant. Inside a sandbox it cannot
  // reach a host daemon (execution-docker `mount-vet.ts` forbids the docker socket mount, and the
  // sandbox backend attests `noDockerSocket`); on a `local` workspace it can.
  const decide = {
    sessionMission,
    guard,
    meta: MISSION_TOOL_META,
    paused: (missionId: string, cls: string) => isClassPaused(d.built().view, missionId, cls),
  };
  // Standard mode: a call the owner would be asked about becomes a non-blocking question that parks
  // the one item the goal works on (`MissionAutoDecider`, `MissionDecisionService.ask`).
  const decider = new MissionAutoDecider({
    ...decide,
    audit,
    constitution: d.constitution,
    questions: {
      ask: (input) => d.built().questions.ask(input),
      takeApproval: (missionId, key) => d.built().questions.takeApproval(missionId, key),
    },
    itemOf: async (sessionId) => {
      const tag = missionTagOf((await sessionKeyOf(sessionId)) ?? '');
      return tag?.kind === 'goal'
        ? (d.built().view.findBacklogByGoalId(tag.goalId)?.id ?? null)
        : null;
    },
  });
  const providerOf = async (missionId: string): Promise<string | undefined> => {
    const charter = await d.built().charters.load(missionId);
    if (charter === null) return undefined;
    const provider =
      charter.workspace?.provider ??
      (await d.defaultSandboxProvider?.()) ??
      (await d.posture?.defaultSandboxProvider());
    return provider === undefined || provider === 'local' ? undefined : provider;
  };
  const gitRemoteOf = async (missionId: string): Promise<string | undefined> =>
    (await d.built().charters.load(missionId))?.grant.git?.remote;
  const workspaceFolderOf = async (missionId: string) => {
    const charter = await d.built().charters.load(missionId);
    const folder = charter?.workspace?.folder;
    return folder === undefined ? undefined : { folder, gitRemote: charter?.grant.git?.remote };
  };
  // The mission's CURRENT charter, read at each box creation (G-MSN-WSNET); a charter that cannot be read throws.
  const workspaceNetworkOfMission = async (missionId: string) => {
    const charter = await d.built().charters.load(missionId);
    if (charter === null) throw new Error(`no charter for mission ${missionId}`);
    return workspaceNetworkOf(charter);
  };
  const noAgents: CodingAgentRegistry = { has: () => false };
  const codingAgents = d.codingAgents ?? noAgents;
  return {
    gate: (payload, contained) =>
      createMissionGrantGate({
        ...decide,
        audit,
        contained: async ({ sessionId, personalityId }) => {
          const key = await sessionKeyOf(sessionId);
          return key !== null && contained?.(personalityId, key, childContainedCtx(key)) === true;
        },
      })(payload),
    missionAsk: decider.answer,
    onSmartDeny: decider.reviewerDenied,
    missionOfKey: resolveKey,
    missionOfGoalKey: (sessionKey) => {
      const tag = missionTagOf(sessionKey);
      if (tag?.kind !== 'goal') return null;
      // The goal's own origin first: a plain goal (missions off) must never open the ledger (F4).
      const origin = d.goalStore.get(tag.goalId)?.origin;
      if (!isMissionOrigin(origin)) return null;
      const item = d.built().view.findBacklogByGoalId(tag.goalId);
      return item === null || origin !== `mission:${item.missionId}`
        ? null
        : { missionId: item.missionId, goalId: tag.goalId };
    },
    canStart: (missionId, runnerName) =>
      createMissionCanStart({ guard, codingAgents })(missionId, runnerName),
    wrapGate: (inner, missionId) =>
      createMissionAcpWrap({ guard, meta: ACP_TOOL_META, audit, paused: decide.paused })(
        inner,
        missionId,
      ),
    providerOf,
    gitRemoteOf,
    workspaceFolderOf,
    workspaceNetworkOf: workspaceNetworkOfMission,
    earlierWorkOf: async (missionId, goalId) => {
      const { view } = d.built();
      const me = view.findBacklogByGoalId(goalId);
      if (me === null) return undefined;
      const prev = view
        .listBacklog(missionId)
        .filter(
          (i) =>
            i.sourceKind === 'plan' &&
            i.kind === 'code' &&
            i.state === 'done' &&
            i.goalId !== null &&
            i.rank < me.rank,
        )
        .sort((a, b) => b.rank - a.rank)[0];
      const sha = prev?.goalId ? d.goalStore.get(prev.goalId)?.verifiedSha : undefined;
      return prev?.goalId && sha ? { goalId: prev.goalId, sha } : undefined;
    },
    runnerFor: async (goalId) => {
      const { view, charters } = d.built();
      const item = view.findBacklogByGoalId(goalId);
      if (item === null) return null;
      // The goal's own origin must name the item's mission (as `missionOfGoalKey` does): a goal linked
      // to a backlog item of another mission, or a plain goal, is no mission goal.
      if (d.goalStore.get(goalId)?.origin !== `mission:${item.missionId}`) return null;
      // A version's verify goal never codes, whatever coding agent the charter names (bridge.ts).
      if (isVersionVerifyItem(item)) return { kind: 'verify' };
      if (item.kind !== 'code') return { kind: 'native' };
      const charter = await charters.load(item.missionId);
      const agent = charter === null ? null : resolveMissionCodingAgent(charter, codingAgents);
      if (agent?.ok !== true) return null;
      return agent.name === BUILTIN_CODING_AGENT
        ? { kind: 'native' }
        : { kind: 'acp', agent: agent.name };
    },
    isVerifyGoal: (goalId) => {
      const item = d.built().view.findBacklogByGoalId(goalId);
      return (
        item !== null &&
        isVersionVerifyItem(item) &&
        d.goalStore.get(goalId)?.origin === `mission:${item.missionId}`
      );
    },
    noteFyi: (missionId, payload) => {
      d.built().audit.append({ missionId, kind: 'fyi', actor: 'system', payload });
    },
    strandWindowsOf: async (missionId) => {
      const { view } = d.built();
      const mission = view.getMission(missionId);
      if (mission === null) return undefined;
      const yolo = yoloActive(mission.mode, await d.constitution());
      // Every goal the mission ever ran: the items' current goals and each `goal_ended` event's goal.
      const ids = new Set<string>();
      for (const i of view.listBacklog(missionId)) if (i.goalId !== null) ids.add(i.goalId);
      for (const e of view.listEvents(missionId)) {
        if (e.kind !== 'goal') continue;
        const id = goalIdOf(e.payloadJson);
        if (typeof id === 'string') ids.add(id);
      }
      const windows: StrandWindow[] = [];
      for (const goalId of ids) {
        const g = d.goalStore.get(goalId);
        if (g?.origin !== `mission:${missionId}` || !ABANDONED.has(g.status ?? '')) continue;
        if (typeof g.startedAt !== 'number') continue;
        // Read only for an abandoned goal, at seed time (not per tick): the stream bounds a goal with no end stamp.
        windows.push(
          strandWindowOf(
            goalId,
            { startedAt: g.startedAt, completedAt: g.completedAt },
            d.goalStore.getEvents?.(goalId) ?? [],
          ),
        );
      }
      return { yolo, windows };
    },
    ledger: { run: (input, effect) => d.built().act.ledger.run(input, effect) },
    budget: { reserve: (input) => d.built().act.budget.reserve(input) },
    onGoalEnded: (goal, status, level) => {
      // Only a mission's goal opens the ledger; every other goal ends without a read.
      if (!isMissionOrigin(goal.origin)) return;
      const settled = d.built().act.onGoalEnded(goal, status, level);
      if (status === 'completed') d.onGoalCompleted?.(goal.origin.slice('mission:'.length));
      return settled;
    },
    network: createMissionNetwork({
      built: () => {
        const b = d.built();
        return { view: b.view, audit: b.audit, guard: b.act.guard };
      },
    }),
  };
}
