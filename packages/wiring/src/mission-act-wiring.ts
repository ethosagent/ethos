import type { SandboxExecPort } from '@ethosagent/execution-coding-agents';
import type { SandboxLifecycleManager } from '@ethosagent/execution-sandbox';
import {
  GIT_MERGE_META,
  GIT_PUSH_META,
  HOST_FS_TOOLS,
  type MissionPosturePorts,
  STATIC_TOOL_META,
  UnresolvedSessionError,
} from '@ethosagent/mission-runner';
import {
  DEPLOY_META,
  type DeployDeps,
  type GitExec,
  type GitMergeDeps,
  PR_MERGE_META,
  PR_OPEN_META,
  type PrMergeDeps,
  type PrNetSeams,
  REPO_CREATE_META,
  ROLLBACK_META,
  SERVICE_CREATE_META,
  type ServicePort,
} from '@ethosagent/tools-missions';
import type {
  BacklogItem,
  ExecChunk,
  ExecutionPosture,
  Goal,
  InitiativeConfigPort,
  MissionAction,
  MissionToolMetaTable,
  PersonalityConfig,
  SandboxWorkloadKind,
} from '@ethosagent/types';
import { type SandboxRoutingConfig, sandboxRoutedProvider } from './resolve-execution-posture';

// The pure pieces of the mission Act wiring (Task 2.5c). `compose-missions-act.ts` builds the gate,
// guard, decider, ledger and bridge from these; `mission-act-binding.ts` holds what the loop host
// needs before the missions runtime exists.

/**
 * The tool table the grant gate and the decider read: `STATIC_TOOL_META` plus the mission tools'
 * own entries. A tool that is in no entry is refused `tool_unclassified` for a mission goal, so a
 * new tool cannot reach one until it is classified here (pinned by `mission-tool-census.test.ts`).
 * `mission_define` and `mission_report` are for the owner's chat; a mission goal cannot draft
 * charters or send reports (`chat_only`), `mission_status` only reads.
 */
export const MISSION_TOOL_META: MissionToolMetaTable = {
  ...STATIC_TOOL_META,
  git_push: GIT_PUSH_META,
  git_merge: GIT_MERGE_META,
  pr_open: PR_OPEN_META,
  pr_merge: PR_MERGE_META,
  deploy: DEPLOY_META,
  rollback: ROLLBACK_META,
  repo_create: REPO_CREATE_META,
  service_create: SERVICE_CREATE_META,
  mission_status: { effect: 'none' },
  // Books a wake for the mission itself: no outside effect. Its caps are the charter's
  // `self_schedule.max_pending`, `stop.ends_on` and the budget hold (`WakeQueue.enqueue`).
  mission_schedule: { effect: 'none' },
  mission_define: { effect: 'refuse', code: 'chat_only' },
  mission_report: { effect: 'refuse', code: 'chat_only' },
};

/**
 * The table the ACP gate reads (`createMissionAcpWrap`): `MISSION_TOOL_META` with the host file
 * tools `none`. A coding agent's own `edit`, `delete` and `search` are mapped onto `write_file`,
 * `patch_file` and `search_files` (`ethosToolsForAcpKind`), but the agent runs them inside the
 * mission's box, never through `ctx.scopedFs`, so the `host_fs` refusal of the native path does not
 * apply. Pinned by `mission-act-wiring.test.ts`, "ACP_TOOL_META".
 */
export const ACP_TOOL_META: MissionToolMetaTable = {
  ...MISSION_TOOL_META,
  ...Object.fromEntries(HOST_FS_TOOLS.map((name) => [name, { effect: 'none' as const }])),
};

/**
 * `PrMergeDeps.ownPr` over the ledger: true only when this mission has a `done` `pr_open` row for
 * the same repo whose recorded result carries that PR number (the row `pr_open` settles with
 * `{ number, url, repo }`). Anything unreadable is false, so a foreign PR is never merged.
 * Pinned by mission-act-wiring.test.ts "ownPrOf".
 */
export const ownPrOf =
  (listActions: (missionId: string) => MissionAction[]): PrMergeDeps['ownPr'] =>
  ({ missionId, repo, number }) =>
    listActions(missionId).some((a) => {
      if (a.actionClass !== 'pr_open' || a.state !== 'done' || a.target !== `github:${repo}`) {
        return false;
      }
      try {
        return (
          (JSON.parse(a.resultJson ?? 'null') as { number?: unknown } | null)?.number === number
        );
      } catch {
        return false;
      }
    });

/** A `ServicePort` with no provider: `service_create` answers `no_service_provider` and records nothing. */
export const UNBOUND_SERVICES: ServicePort = {
  available: async () => false,
  create: async () => ({ ok: false, code: 'no_service_provider' }),
  archive: async () => ({ ok: false, code: 'no_service_provider' }),
};

/** What `deploy`, `rollback` and the deploy undo port need from the host (`DeployDeps` minus the ledger and gate). */
export type DeployHostPorts = Pick<
  DeployDeps,
  | 'composeConfigExec'
  | 'dockerHostExec'
  | 'dockerHostBound'
  | 'workspaceOf'
  | 'readFile'
  | 'realpath'
  | 'remote'
  | 'canary'
>;

/**
 * The deploy ports production binds today: none. A `local` target is refused `no_docker_host` (there
 * is no trusted host docker exec to bind, deploy-local.ts header), a `vercel` target
 * `no_deploy_credential` (no `remote`), and nothing is recorded in either case. The undo port gets
 * the same binding, so an undo of a deploy answers the same codes, not `no_undo_port`.
 */
export const UNBOUND_DEPLOY: DeployHostPorts = {
  composeConfigExec: async () => ({ code: 127, stdout: '', stderr: 'no_docker_host' }),
  dockerHostExec: async () => ({ code: 127, stdout: '', stderr: 'no_docker_host' }),
  dockerHostBound: false,
  workspaceOf: async () => null,
  readFile: async () => null,
  realpath: async () => null,
};

/** Ports a host may bind for the L2/L3 tools; each absent one is the unbound default above. */
export interface MissionHostPorts {
  /** Seams for the `api.github.com` requests of `pr_merge` and the GitHub undo ports and probes. */
  githubNet?: PrNetSeams;
  deploy?: DeployHostPorts;
  /**
   * `PrMergeDeps.verificationOf`. Absent: the goal's `verificationLevel` with no commit sha, so
   * `pr_merge` refuses `verified_sha_mismatch` (nothing records the commit a goal was verified at).
   */
  verificationOf?: PrMergeDeps['verificationOf'];
  /**
   * `GitMergeDeps.ciOf`: CI for a commit of the granted bare repo. Absent: the repo's `refs/notes/ci`
   * note (`createGitNotesCi`), which the repo's post-receive hook writes.
   */
  ciOf?: GitMergeDeps['ciOf'];
}

export interface MissionInitiativeOpenerDeps {
  /** `InitiativeConfigService` (the L10 single writer of `initiatives/*.yaml`), as its port. */
  config: InitiativeConfigPort;
  /** Records the mission link of a new initiative (`InitiativeStore.setMissionLink`). */
  link(initiativeId: string, missionId: string): void;
  /** The mission's level and its charter's `initiatives` ids now; `null` when it is unknown. */
  mission(missionId: string): Promise<{ level: number; initiatives?: string[] } | null>;
}

/**
 * Level 4 "opens initiatives under itself": the mission starts an initiative as the runner, so the
 * draft is agent-origin. The ONLY write path is `config.save` (`InitiativeConfigService`, which
 * validates, clamps the budget and persists; it refuses a runner save that is not agent-origin and
 * a duplicate id). This function takes no Storage and writes no file; the link is made only after
 * the service accepted the draft. Pinned by `mission-l4-create.test.ts`, "openMissionInitiative".
 * It refuses, before any save, unless `deps.mission` reports level 4 and the charter's `initiatives`
 * lists the draft's id (pinned by "refuses unless the mission is level 4").
 * Limitation: if `link` throws after the save, the initiative exists unlinked (no rollback: the config
 * service has no delete here); the result is `ok: false` with `orphanId` so the caller can report it.
 * Limitation: no tool exposes this to the model yet; it is the seam a level-4 caller binds.
 */
export async function openMissionInitiative(
  deps: MissionInitiativeOpenerDeps,
  input: {
    missionId: string;
    personalityId: string;
    sessionId: string;
    draft: Record<string, unknown>;
  },
): Promise<{ ok: true; id: string } | { ok: false; error: string; orphanId?: string }> {
  const mission = await deps.mission(input.missionId);
  if (mission === null) return { ok: false, error: `mission ${input.missionId} not found` };
  if (mission.level !== 4) {
    return { ok: false, error: 'opening an initiative needs mission level 4' };
  }
  const wanted = input.draft.id;
  if (typeof wanted !== 'string' || !(mission.initiatives ?? []).includes(wanted)) {
    return { ok: false, error: "the charter's initiatives does not list this initiative" };
  }
  const saved = await deps.config.save({
    personalityId: input.personalityId,
    op: 'create',
    draft: { ...input.draft, origin: 'agent' },
    sessionId: input.sessionId,
    confirmedBy: 'runner',
  });
  if (!saved.ok) return { ok: false, error: saved.error };
  try {
    deps.link(saved.id, input.missionId);
  } catch {
    return {
      ok: false,
      error: `initiative ${saved.id} was saved but not linked to the mission (link failed)`,
      orphanId: saved.id,
    };
  }
  return { ok: true, id: saved.id };
}

/** True for a goal whose `origin` is a mission's (`mission:<id>`). */
export const isMissionOrigin = (origin: string | undefined): boolean =>
  origin?.startsWith('mission:') === true;

/**
 * The ones a mission goal's own turns may call (they act, inside the grant). `pr_merge` (level 2),
 * `deploy` and `rollback` (level 3) are listed so a goal of such a mission can reach them; the grant
 * gate refuses them `above_level` below their level.
 */
export const MISSION_GOAL_TOOLS = [
  'git_push',
  'pr_open',
  'pr_merge',
  'git_merge',
  'deploy',
  'rollback',
] as const;

export type MissionSessionTag =
  | { kind: 'mission'; missionId: string }
  | { kind: 'goal'; goalId: string }
  | null;

/** What a session key says it is: a mission report session, a goal session, or neither. Pure. */
export function missionTagOf(sessionKey: string): MissionSessionTag {
  const mission = /^mission:([^:]+)(?::|$)/.exec(sessionKey);
  if (mission?.[1] !== undefined) return { kind: 'mission', missionId: mission[1] };
  const goal = /^goal:([^:]+)(?::|$)/.exec(sessionKey);
  if (goal?.[1] !== undefined) return { kind: 'goal', goalId: goal[1] };
  return null;
}

export interface MissionSessionResolverDeps {
  /** The session row id to its key (cached by the caller); `null` when the session is unknown. */
  sessionKeyOf(sessionId: string): Promise<string | null>;
  goal(goalId: string): Pick<Goal, 'origin'> | null;
  /** True while nothing may be opened: missions are off and no ledger exists. */
  inert(): Promise<boolean>;
  /** The ledger reads; only called once `inert()` is false. */
  view(): {
    getMission(id: string): { id: string } | null;
    findBacklogByGoalId(goalId: string): Pick<BacklogItem, 'missionId'> | null;
  };
}

/**
 * The `MissionSessionResolver` (`createMissionGrantGate`, `MissionAutoDecider`): hook payload
 * `sessionId` to the mission that owns it. `mission:<id>:*` is the mission. `goal:<goalId>:*` is
 * the mission whose backlog item has that goal (`findBacklogByGoalId`, never the goal's origin
 * alone: plan D-P2-3) and whose id is the goal's `mission:<id>` origin. A goal whose origin names a
 * mission but that no backlog link resolves, a goal session whose goal row is missing, a session id
 * with no row that is itself mission- or goal-shaped, or any mission session while no ledger exists,
 * throws `UnresolvedSessionError` (the gate refuses `unresolved_session`; 2.1 review S7, 2.5
 * review F6). Every other session is `null` and costs no store read. Pinned by
 * `mission-act-e2e.test.ts` and `mission-act-wiring.test.ts`.
 */
export function createMissionSessionResolver(deps: MissionSessionResolverDeps) {
  return async (sessionId: string): Promise<string | null> => {
    const key = await deps.sessionKeyOf(sessionId);
    if (key === null) {
      // No row: only an id that itself names a mission or goal session is refused (fail closed).
      if (missionTagOf(sessionId) !== null) {
        throw new UnresolvedSessionError(`session ${sessionId} has no row`);
      }
      return null;
    }
    const tag = missionTagOf(key);
    if (tag === null) return null;
    if (tag.kind === 'goal') {
      const origin = deps.goal(tag.goalId)?.origin;
      if (origin === undefined) throw new UnresolvedSessionError(`goal ${tag.goalId} has no row`);
      if (!isMissionOrigin(origin)) return null;
      if (await deps.inert()) {
        throw new UnresolvedSessionError(`goal ${tag.goalId} has origin ${origin}, no ledger`);
      }
      const item = deps.view().findBacklogByGoalId(tag.goalId);
      if (item === null || origin !== `mission:${item.missionId}`) {
        throw new UnresolvedSessionError(
          `goal ${tag.goalId} has origin ${origin}, no backlog item`,
        );
      }
      return item.missionId;
    }
    if (await deps.inert()) throw new UnresolvedSessionError(`mission ${tag.missionId}, no ledger`);
    if (deps.view().getMission(tag.missionId) === null) {
      throw new UnresolvedSessionError(`mission ${tag.missionId} does not exist`);
    }
    return tag.missionId;
  };
}

/** The goal and mission a session key names, for the tools (`resolveMission`) and the ACP runner. */
export function goalOfSessionKey(sessionKey: string): string | null {
  const tag = missionTagOf(sessionKey);
  return tag?.kind === 'goal' ? tag.goalId : null;
}

export interface MissionPostureDeps {
  personalities: { get(id: string): PersonalityConfig | undefined };
  /** `execution.remote` and `execution.sandbox.*` as loaded; `null` or `undefined`: cannot tell. */
  routing: () => Promise<Partial<SandboxRoutingConfig> | null | undefined>;
  defaultSandboxProvider: () => Promise<string | undefined>;
  /**
   * The loop host's resolved posture per personality (`CreateAgentLoopResult.executionPostureFor`):
   * authoritative when present, since it also knows trust, credentials and availability. A process
   * without a loop (the CLI, the web without a host) omits it and reads the routing config.
   */
  executionPostureFor?: (personalityId: string) => ExecutionPosture | undefined;
  /**
   * `execution.sandbox.workloads` as loaded; `undefined` is the config default (all four kinds).
   * A box holds a mission's commands only when `goals` is listed: `createWorkloadRoutedBackend`
   * (sandbox-workload-router.ts) sends any other kind's `goal:` exec to the personality's normal
   * backend, which can be the host.
   */
  workloads?: () => Promise<readonly SandboxWorkloadKind[] | undefined>;
}

/**
 * `MissionPosturePorts` over the personality's tool execution backend. A personality's tools run in
 * the mission's box only when they are routed to the same sandbox provider the charter names:
 * `posture.backend === 'sandbox'` with that `sandboxProvider` (host), or the routing config sending
 * the personality to it (`sandboxRoutedProvider`, a process without a loop). `docker`, `local`,
 * `ssh` and a routed-elsewhere personality are `false`; an unknown personality, an unreadable
 * config or a posture with no backend is `null` (refused `posture_unknown`, fail closed). Both
 * branches are `false` when `goals` is not in `execution.sandbox.workloads` (`workloads`, G2).
 * Pinned by `mission-act-wiring.test.ts`. Limitation: a routed-but-down provider reads as in the box here;
 * the sandbox backend itself refuses the call, never falling back to the host.
 */
export function createMissionPosturePorts(deps: MissionPostureDeps): MissionPosturePorts {
  return {
    defaultSandboxProvider: deps.defaultSandboxProvider,
    toolsInSandbox: async (personalityId, provider) => {
      const listed = await deps.workloads?.();
      const goalsInBox = listed === undefined || listed.includes('goals');
      if (deps.executionPostureFor !== undefined) {
        const posture = deps.executionPostureFor(personalityId);
        if (posture === undefined) return null;
        return goalsInBox && posture.backend === 'sandbox' && posture.sandboxProvider === provider;
      }
      const personality = deps.personalities.get(personalityId);
      const routing = await deps.routing();
      if (personality === undefined || routing === null || routing === undefined) return null;
      const cfg: SandboxRoutingConfig = {
        remote: routing.remote ?? 'ssh',
        for: routing.for ?? {},
        ...(routing.provider !== undefined ? { provider: routing.provider } : {}),
      };
      return goalsInBox && sandboxRoutedProvider(personality, cfg)?.provider === provider;
    },
  };
}

/** A mission's box: the manager of the provider its charter names, or `null` (never the host). */
export interface MissionBoxes {
  managerFor(
    missionId: string,
  ): Promise<Pick<SandboxLifecycleManager, 'exec' | 'capabilities'> | null>;
}

const MISSION_KEY = /^mission:(.+)$/;
const missionOfKey = (key: string): string | null => MISSION_KEY.exec(key)?.[1] ?? null;

/**
 * The `AcpMissionDeps.port`: the ACP host's exec, over the mission's sandbox manager. `teardown`
 * maps to `SandboxExecContext.teardown` (the cleanup that kills the agent skips the cost cap). A
 * key that is not `mission:<id>` or a mission with no box throws: nothing falls back to the host.
 */
export function createSandboxExecPort(boxes: MissionBoxes): SandboxExecPort {
  const manager = async (key: string) => {
    const id = missionOfKey(key);
    const m = id === null ? null : await boxes.managerFor(id);
    if (m === null) throw new Error(`mission_box_unavailable: ${key}`);
    return m;
  };
  return {
    async *exec(key, cmd, o): AsyncIterable<ExecChunk> {
      const m = await manager(key);
      const { chunks } = await m.exec(
        key,
        cmd,
        {
          env: o.env,
          ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
          ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
          ...(o.signal !== undefined ? { signal: o.signal } : {}),
          ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
        },
        { teardown: o.teardown === true },
      );
      yield* chunks;
    },
    stdinSupported: async (key) => (await manager(key)).capabilities.stdin === true,
  };
}

/** Single-quotes one argv word for `sh -c`. */
export const shellQuote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

const GIT_TIMEOUT_MS = 120_000;

/**
 * The `GitExec` of `git_push` and its undo, bound to the sandbox exec, never the host: `git` runs
 * with argv quoted for `sh -c` and no credential in the environment. `worktree` runs in the box of
 * the calling session (its own `workspaceKey`; the host cwd is never sent, plan D8); `remote` runs
 * in the mission's box at the remote's own path. An empty mission id (an undo whose action carries
 * none) or a mission with no box answers a failure, not a host run. Pinned by
 * `mission-act-e2e.test.ts` (a real bare repo behind a fake box).
 */
export function createSandboxGitExec(boxes: MissionBoxes): GitExec {
  return async (args, opts) => {
    const fail = (stderr: string) => ({ code: 126, stdout: '', stderr });
    if (opts.missionId === '') return fail('mission_unknown');
    const manager = await boxes.managerFor(opts.missionId);
    if (manager === null) return fail('mission_box_unavailable');
    const remote = opts.where === 'remote';
    const key = remote ? `mission:${opts.missionId}` : opts.workspaceKey;
    if (key === undefined) return fail('workspace_unknown');
    const cmd = ['git', ...args].map(shellQuote).join(' ');
    let stdout = '';
    let stderr = '';
    let code = -1;
    try {
      const { chunks } = await manager.exec(
        key,
        cmd,
        {
          env: { GIT_TERMINAL_PROMPT: '0' },
          ...(remote ? { cwd: opts.cwd } : {}),
          timeoutMs: GIT_TIMEOUT_MS,
        },
        {},
      );
      for await (const c of chunks) {
        if (c.stream === 'stdout') stdout += c.data;
        else if (c.stream === 'stderr') stderr += c.data;
        else if (c.stream === 'exit') code = c.code;
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    return { code, stdout, stderr };
  };
}
