import {
  type AcpGatePolicy,
  AcpJobRunner,
  type AcpMissionDeps,
  ethosToolsForAcpKind,
} from '@ethosagent/execution-coding-agents';
import {
  BUILTIN_CODING_AGENT,
  createMissionAcpGate,
  type MissionAcpGateDeps,
} from '@ethosagent/mission-runner';
import type {
  ExecutionBackend,
  JobRunnerFactoryContext,
  JobRunnerRegistry,
  Logger,
  PersonalityConfig,
} from '@ethosagent/types';

/** One `background.acp.agents.<name>` entry, already parsed by `@ethosagent/config`. */
export interface AcpAgentConfig {
  command: string;
  args?: string[];
  image: string;
}

export interface RegisterAcpJobRunnersDeps {
  jobRunners: Pick<JobRunnerRegistry, 'register' | 'resolve'>;
  /** `config.background?.acp?.agents ?? {}` — empty means nothing is registered. */
  acpAgents: Record<string, AcpAgentConfig>;
  /**
   * The SAME docker execution backend (and therefore the same mount
   * derivation) Pi and personality command execution use — resolved ONCE by
   * the caller and shared across every configured agent, not re-resolved per
   * entry (D4's containment claim is one mount derivation, not N).
   */
  backend: Pick<ExecutionBackend, 'mountsFor' | 'isAvailable'>;
  resolvePersonality: (id: string) => PersonalityConfig | undefined;
  ethosHome: string;
  cwd: string;
  /** The shared `InteractionRouter`-backed gate — same instance every registered agent uses. */
  gate: AcpGatePolicy;
  logger: Logger;
  /**
   * Mission jobs (Task 2.4b): a job `resolve` maps to a mission goal runs in the mission's sandbox
   * box and its tool calls pass the mission grant (`createMissionAcpWrap`). Absent: every job takes
   * the docker path, as before.
   */
  mission?: AcpMissionDeps;
}

/**
 * The `AcpMissionDeps.wrapGate` for a mission: the mission grant gate over the router gate, with the
 * ACP-kind-to-Ethos-tool table `createPersonalityGate` reads (`ethosToolsForAcpKind`), so the two
 * gates classify a call by the same table. `AcpJobRunner.streamMission` puts `createPersonalityGate`
 * OUTSIDE it and passes the mission id, so deny rules and the toolset refuse first
 * (`mission-acp-gate-order.test.ts`, `runner-mission.test.ts`).
 */
export function createMissionAcpWrap(
  deps: Omit<MissionAcpGateDeps, 'ethosToolsFor'>,
): AcpMissionDeps['wrapGate'] {
  const wrap = createMissionAcpGate({
    ...deps,
    ethosToolsFor: (req) => ethosToolsForAcpKind(req.kind),
  });
  return (inner, missionId) => wrap(inner, missionId);
}

/**
 * T4/I3 — turn the parsed `background.acp.agents` roster into registered
 * `JobRunner`s, one per configured agent id (D-ACP2: each entry is its OWN
 * runner name, e.g. `runner: 'claude'`/`runner: 'gemini'`, never a single
 * generic `'acp'` runner with a sub-parameter).
 *
 * Extracted out of `build-agent-loop.ts` (mirroring `fs-reach-dirs.ts`'s own
 * extraction) so the roster-to-registration mapping is unit-testable without
 * needing a live docker daemon, a real `InteractionRouter`, or the rest of
 * `createAgentLoop`'s machinery — see `__tests__/register-acp-job-runners.test.ts`.
 *
 * Returns the runner names registered WITH the mission deps (empty when `deps.mission` is absent):
 * the set a mission's `codingAgents` registry binds to, not `JobRunnerRegistry.list()`, which also
 * holds runners that cannot run a mission's agent (`mission-acp-gate-order.test.ts`).
 */
export async function registerAcpJobRunners(deps: RegisterAcpJobRunnersDeps): Promise<string[]> {
  const missionRunners: string[] = [];
  // `ethos` is the built-in mission coder (`BUILTIN_CODING_AGENT`): an ACP runner of that name
  // would shadow it in `workspace.coding_agent`. Pinned by `register-acp-job-runners.test.ts`.
  if (Object.hasOwn(deps.acpAgents, BUILTIN_CODING_AGENT)) {
    throw new Error(
      `background.acp.agents.${BUILTIN_CODING_AGENT}: "${BUILTIN_CODING_AGENT}" is the built-in mission coder; name the runner something else`,
    );
  }
  for (const [name, agentConfig] of Object.entries(deps.acpAgents)) {
    deps.jobRunners.register(
      name,
      () =>
        new AcpJobRunner({
          backend: deps.backend,
          resolvePersonality: deps.resolvePersonality,
          ethosHome: deps.ethosHome,
          cwd: deps.cwd,
          image: agentConfig.image,
          command: agentConfig.command,
          ...(agentConfig.args ? { args: agentConfig.args } : {}),
          name,
          gate: deps.gate,
          logger: deps.logger,
          ...(deps.mission ? { mission: deps.mission } : {}),
        }),
    );
    const ctx: JobRunnerFactoryContext = { logger: deps.logger };
    await deps.jobRunners.resolve(name, ctx);
    if (deps.mission) missionRunners.push(name);
  }
  return missionRunners;
}
