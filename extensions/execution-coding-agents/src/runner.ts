import { deriveFsReachPaths } from '@ethosagent/core';
import { resolveNetworkMode } from '@ethosagent/execution-docker';
import { narrowedToolset, SUMMARY_INSTRUCTION } from '@ethosagent/job-runner';
import type {
  AgentEvent,
  BackgroundJob,
  DetailRow,
  ExecChunk,
  ExecutionBackend,
  JobRunner,
  JobRunnerContext,
  Logger,
  PersonalityConfig,
  RunnerCapabilities,
} from '@ethosagent/types';
import { type AcpGatePolicy, createAutoApproveGate, createPersonalityGate } from './acp-gate';
import { ACP_PROTOCOL_VERSION } from './acp-protocol';
import { CLAUDE_CODE_ACP_CAPABILITIES, CLAUDE_CODE_ACP_RUNNER_NAME } from './capabilities';
import { runAcpHost } from './host';
import {
  buildMissionWorktreeCommand,
  DEFAULT_MISSION_REPO_DIR,
  DEFAULT_MISSION_WORKTREES_DIR,
  missionWorktreeDir,
} from './mission-workspace';
import { SandboxAcpHost, type SandboxAcpHostDeps, type SandboxExecPort } from './sandbox-host';
import { acpWorkspacePaths, assertWorkspaceInReach, prepareWorkspace } from './worktree';

/** A Node process running a coding agent; the 256MB exec default is not enough. */
const DEFAULT_MEMORY_MB = 2_048;

export interface AcpJobRunnerDeps {
  /**
   * The docker execution backend — the SAME instance (and therefore the same
   * mount derivation, forbidden-mount denylist, and constitution enforcement)
   * that personality command execution and `execution-pi` use. D4 is only
   * true because this is not a second implementation.
   */
  backend: Pick<ExecutionBackend, 'mountsFor' | 'isAvailable'>;
  /** Resolves a job's personality; its `fs_reach` decides where the run may write. */
  resolvePersonality: (id: string) => PersonalityConfig | undefined;
  /** `${ETHOS_HOME}` — the substitution root, and the parent of `worktrees/`. */
  ethosHome: string;
  /** `${CWD}` — the substitution root for a personality that declares no workdir. */
  cwd: string;
  /** Digest-pinned image with the agent binary reachable inside it. */
  image: string;
  memoryMb?: number;
  /** The ACP agent binary to exec inside the container. */
  command: string;
  /** Args after `command`. Defaults to none. */
  args?: string[];
  /**
   * The tool-call decision. Production wires `createRouterGate` (the worker
   * router); absent, it defaults to auto-approve so a standalone construction
   * still runs. Either way `run` wraps it in `createPersonalityGate`, so the
   * job personality's deny rules and toolset refuse first (S12).
   */
  gate?: AcpGatePolicy;
  /**
   * D-ACP2 — one class serves every real ACP-native agent. `name`/
   * `capabilities` default to the one provenance-checked agent this phase
   * proves against (Claude Code's official adapter); a second registered
   * agent (T4/T5) passes its own.
   */
  name?: string;
  capabilities?: RunnerCapabilities;
  logger?: Logger;
  /**
   * Mission jobs (Task 2.4b). A job `resolve` maps to a mission goal runs in the mission's sandbox
   * box through `SandboxAcpHost`, never in the docker backend above; every other job is unchanged.
   * Absent: no job is a mission's.
   */
  mission?: AcpMissionDeps;
}

export interface AcpMissionDeps {
  /** The mission and goal a job works for (from its parent session key), or `null`. */
  resolve(job: BackgroundJob): { missionId: string; goalId: string } | null;
  /**
   * May this mission act right now, with THIS runner (`createMissionCanStart` in mission-runner:
   * the act guard with its posture, a level of 1 or above, and the charter's coding agent being
   * `runnerName`)? Asked before the box is touched; `code` becomes the error event's
   * `mission_not_actionable:<code>`.
   */
  canStart(
    missionId: string,
    runnerName: string,
  ): Promise<{ ok: true } | { ok: false; code: string }>;
  /**
   * Wraps the router/auto-approve gate with the mission grant decision (`createMissionAcpGate`) for
   * `missionId`, the mission `resolve` mapped the job to. `createPersonalityGate` wraps the result,
   * so deny rules and the toolset refuse first.
   */
  wrapGate(inner: AcpGatePolicy, missionId: string): AcpGatePolicy;
  port: SandboxExecPort;
  /** The mission repo inside the box; default `/workspace/repo`. */
  repoDir?: string;
  /** Parent of the per-goal worktrees inside the box; default `/workspace/goals`. */
  worktreesDir?: string;
  /**
   * Agent environment for the long exec. Limitation: nothing here strips a credential a caller
   * puts in it; plan D-P2-6 is that wiring passes none, and the box's own contents are what a
   * hostile agent can reach.
   */
  env?: Record<string, string>;
  host?: SandboxAcpHostDeps;
}

async function exitCodeOf(it: AsyncIterable<ExecChunk>): Promise<number> {
  // No exit chunk means the exec did not finish normally: never read that as success.
  let code = -1;
  for await (const c of it) if (c.stream === 'exit') code = c.code;
  return code;
}

/**
 * Runs a background job on a real ACP-native coding agent, out of process and
 * inside the sandbox. Everything runner-specific lives here; everything else
 * — the durable row, the abort controller, the heartbeat, spend, the terminal
 * transition — stays in the executor, exactly as it does for Pi and the
 * in-process Ethos runner.
 */
export class AcpJobRunner implements JobRunner {
  readonly name: string;
  readonly capabilities: RunnerCapabilities;

  /** Live hosts, so `describe()` reports facts instead of guesses. */
  private readonly live = new Map<string, { containerName: string; pid?: number }>();
  private readonly gate: AcpGatePolicy;

  constructor(private readonly deps: AcpJobRunnerDeps) {
    this.name = deps.name ?? CLAUDE_CODE_ACP_RUNNER_NAME;
    this.capabilities = deps.capabilities ?? CLAUDE_CODE_ACP_CAPABILITIES;
    this.gate = deps.gate ?? createAutoApproveGate(deps.logger);
  }

  async isAvailable(): Promise<boolean> {
    if (!this.deps.image) return false;
    return this.deps.backend.isAvailable();
  }

  describe(job: BackgroundJob): DetailRow[] {
    const { workspace } = acpWorkspacePaths(this.deps.ethosHome, job.id);
    const live = this.live.get(job.id);
    return [
      { label: 'backend', value: 'docker' },
      // D-ACP5 — per-agent facts, not a hardcoded placeholder: which
      // registered agent this run is on, and the exact command it execs
      // inside the container. Two agents on the same package must not read
      // identically here.
      { label: 'agent', value: this.name },
      { label: 'command', value: [this.deps.command, ...(this.deps.args ?? [])].join(' ') },
      { label: 'protocol', value: `ACP v${ACP_PROTOCOL_VERSION}` },
      { label: 'image', value: this.deps.image },
      { label: 'transport', value: this.capabilities.transport },
      // A fact the kernel enforces: this path is the only writable host path
      // the container is given. Not a hope — see `mountsFor` in `run`.
      { label: 'workspace', value: workspace, tone: 'safe' },
      // The pid of the process ETHOS owns — the `docker exec` client holding
      // the agent's stdio. The agent's own pid lives in the container's
      // namespace and the host cannot see it.
      { label: 'host pid', value: live?.pid === undefined ? '—' : String(live.pid) },
      { label: 'session', value: job.id },
    ];
  }

  run(job: BackgroundJob, ctx: JobRunnerContext): AsyncIterable<AgentEvent> {
    return this.stream(job, ctx);
  }

  /**
   * A mission goal's run: the box is `mission:<id>` (one box per mission), the goal gets its own
   * `git worktree` inside it, and the agent runs over the in-box relay. The gate order is the
   * personality's deny rules and toolset, then the mission grant, then the router; that order is
   * pinned by 'a deny rule refuses before the mission gate is consulted' in `runner-mission.test.ts`
   * (real runner) and `mission-acp-gate-order.test.ts`. Failures are final `error` events, never throws, and the
   * job is tainted before the agent starts, as on the docker path. Pinned by `runner-mission.test.ts`.
   */
  private async *streamMission(
    job: BackgroundJob,
    ctx: JobRunnerContext,
    personality: PersonalityConfig,
    target: { missionId: string; goalId: string },
    mission: AcpMissionDeps,
  ): AsyncIterable<AgentEvent> {
    const allowed = await mission.canStart(target.missionId, this.name);
    if (!allowed.ok) {
      yield {
        type: 'error',
        error: `mission ${target.missionId} may not act: ${allowed.code}`,
        code: `mission_not_actionable:${allowed.code}`,
      };
      return;
    }
    const key = `mission:${target.missionId}`;
    let dir: string;
    let prepare: string;
    try {
      dir = missionWorktreeDir(
        mission.worktreesDir ?? DEFAULT_MISSION_WORKTREES_DIR,
        target.goalId,
      );
      prepare = buildMissionWorktreeCommand(mission.repoDir ?? DEFAULT_MISSION_REPO_DIR, dir);
    } catch (err) {
      yield {
        type: 'error',
        error: err instanceof Error ? err.message : String(err),
        code: 'acp_worktree_failed',
      };
      return;
    }
    let code = -1;
    try {
      code = await exitCodeOf(
        mission.port.exec(key, prepare, { env: {}, signal: ctx.signal, timeoutMs: 60_000 }),
      );
    } catch {
      code = -1;
    }
    if (code !== 0) {
      yield {
        type: 'error',
        error: `could not create the worktree for goal ${target.goalId} in ${key} (exit ${code})`,
        code: 'acp_worktree_failed',
      };
      return;
    }
    ctx.markTainted?.();
    this.deps.logger?.info('acp mission run starting', {
      runner: this.name,
      jobId: job.id,
      missionId: target.missionId,
      goalId: target.goalId,
    });
    yield* new SandboxAcpHost(mission.port, mission.host).run({
      key,
      jobId: job.id,
      prompt: job.prompt + SUMMARY_INSTRUCTION,
      workspace: dir,
      command: this.deps.command,
      args: this.deps.args ?? [],
      env: mission.env ?? {},
      signal: ctx.signal,
      appendLog: ctx.appendLog,
      gate: createPersonalityGate(
        mission.wrapGate(this.gate, target.missionId),
        { ...personality, toolset: narrowedToolset(personality.toolset, job.toolsetNarrowing) },
        this.deps.logger,
      ),
      ...(this.deps.logger ? { logger: this.deps.logger } : {}),
    });
  }

  private async *stream(job: BackgroundJob, ctx: JobRunnerContext): AsyncIterable<AgentEvent> {
    const personality = job.personalityId
      ? this.deps.resolvePersonality(job.personalityId)
      : undefined;
    if (!personality) {
      // No personality, no `fs_reach` — and therefore no defensible mount set.
      // Refusing beats running a foreign process against a guessed boundary.
      throw new Error(
        `job ${job.id} cannot run on '${this.name}': personality '${job.personalityId ?? '(none)'}' did not resolve`,
      );
    }

    const missionJob = this.deps.mission?.resolve(job) ?? null;
    if (missionJob !== null && this.deps.mission) {
      yield* this.streamMission(job, ctx, personality, missionJob, this.deps.mission);
      return;
    }

    const vars = { ethosHome: this.deps.ethosHome, self: personality.id, cwd: this.deps.cwd };
    const { write, workdir } = deriveFsReachPaths(personality, vars);
    const paths = acpWorkspacePaths(this.deps.ethosHome, job.id);
    // D24 — the worktree is inside the personality's declared reach, or the run
    // does not happen. Both paths are checked: they are siblings, so one
    // `${ETHOS_HOME}/worktrees/` entry satisfies both, but neither is assumed.
    assertWorkspaceInReach(personality.id, paths.workspace, write);
    assertWorkspaceInReach(personality.id, paths.sessionDir, write);

    const prepared = await prepareWorkspace(paths, workdir);

    // The container's whole view of the host, derived by the docker backend's
    // `mountsFor` — narrowing `fs_reach` to this run's own paths is what makes
    // `worktree only` true: the personality's other reach is NOT mounted,
    // because the agent is not the personality's own process.
    //
    // No read-only credential mount yet (contrast Pi's config-dir mount) —
    // Open Question 2 ("auth mounting") is unresolved for a real ACP agent;
    // deferred to I3/T4, not invented here.
    const mounts = this.deps.backend.mountsFor({
      ...personality,
      fs_reach: { read: [], write: [prepared.workspace, prepared.sessionDir] },
    });

    this.deps.logger?.info('acp run starting', {
      runner: this.name,
      jobId: job.id,
      workspace: prepared.workspace,
      ...(prepared.sourceRepo ? { sourceRepo: prepared.sourceRepo } : {}),
      mounts: mounts.length,
    });

    // Everything this run hands back — its summary above all, which the
    // gateway's parent-review turn reads — is text an external ACP agent wrote
    // after reading whatever it read, and nothing reports what that was. So
    // the job is marked tainted (`JobRunnerContext.markTainted` →
    // `BackgroundJob.tainted`) conservatively, before the agent starts, and
    // that review turn begins with the post-read downgrade armed
    // (`resolveRunDowngrade`, packages/core/src/agent-loop/stages/per-call-enforcement.ts).
    // Pinned by 'AcpJobRunner.run — the job is marked tainted' in __tests__/runner.test.ts.
    ctx.markTainted?.();

    try {
      yield* runAcpHost({
        jobId: job.id,
        // Background jobs run in summary mode — the parent re-ingests only a
        // bounded digest — so the child prompt carries the same instruction the
        // in-process runner and Pi both append.
        prompt: job.prompt + SUMMARY_INSTRUCTION,
        workspace: prepared.workspace,
        mounts,
        image: this.deps.image,
        memoryMb: this.deps.memoryMb ?? DEFAULT_MEMORY_MB,
        networkMode: resolveNetworkMode(personality),
        command: this.deps.command,
        args: this.deps.args ?? [],
        signal: ctx.signal,
        steerSink: ctx.steerSink,
        appendLog: ctx.appendLog,
        // The personality's deny rules and toolset first, then the gate (S12);
        // the toolset narrowed as the spawning turn was (`narrowedToolset`).
        gate: createPersonalityGate(
          this.gate,
          { ...personality, toolset: narrowedToolset(personality.toolset, job.toolsetNarrowing) },
          this.deps.logger,
        ),
        ...(this.deps.logger ? { logger: this.deps.logger } : {}),
        onStarted: (info) => this.live.set(job.id, info),
      });
    } finally {
      this.live.delete(job.id);
    }
  }
}
