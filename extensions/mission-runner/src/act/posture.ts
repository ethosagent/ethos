import type { MissionCharter } from '@ethosagent/types';

/** The posture answer `MissionActGuard` consumes (`act/guard.ts`). `code` is the refusal. */
export type PostureResult = { ok: true } | { ok: false; code: string };

/** The one provider name that means "the host's own shell": never allowed at level 1 and up. */
export const LOCAL_PROVIDER = 'local';

/** What a mission's posture check needs from the machine. Wiring binds it; tests pass fakes. */
export interface MissionPosturePorts {
  /** The machine's default sandbox provider, used when the charter names none. */
  defaultSandboxProvider(): Promise<string | undefined>;
  /**
   * Do the personality's file and shell tools run inside the mission's box on `provider`, not on
   * the host? `false`: they run on the host. `null`: this process cannot tell (refused as
   * `posture_unknown`: fail closed).
   */
  toolsInSandbox(personalityId: string, provider: string): Promise<boolean | null>;
}

/**
 * The part of the posture a charter alone decides: `posture_no_sandbox` when neither the charter
 * nor the machine names a provider, `posture_local` when the provider is the host (`local`).
 * Level 0 executes nothing, so it has no posture.
 */
export function charterPostureRefusal(
  level: number,
  workspace: { provider?: string | undefined } | undefined,
  defaultProvider: string | undefined,
): 'posture_no_sandbox' | 'posture_local' | null {
  if (level < 1) return null;
  const provider = workspace?.provider ?? defaultProvider;
  if (provider === undefined) return 'posture_no_sandbox';
  return provider === LOCAL_PROVIDER ? 'posture_local' : null;
}

/**
 * Plan "Sandbox-only execution": a mission at level 1 or above acts only inside a sandbox, never on
 * the host shell. Refusals: `posture_no_sandbox`, `posture_local` (the provider is `local`, or the
 * personality's tools run on the host), `posture_unknown` (the port cannot tell, or throws).
 * Level 0 passes. Read only. Enforcer of "code runs in a sandbox at L1+": this function, called by
 * `MissionActGuard.check` (every ACP and tool call), `composeMissions.transition` (activate and
 * resume) and `MissionRunner.tick`; pinned by `mission-posture.test.ts`.
 * Limitation: `toolsInSandbox` is a fact the wiring reports, not something this function observes.
 */
export async function assertMissionPosture(
  subject: {
    level: number;
    personalityId: string;
    workspace?: { provider?: string | undefined } | undefined;
  },
  ports: MissionPosturePorts,
): Promise<PostureResult> {
  if (subject.level < 1) return { ok: true };
  try {
    const fallback = await ports.defaultSandboxProvider();
    const refusal = charterPostureRefusal(subject.level, subject.workspace, fallback);
    if (refusal !== null) return { ok: false, code: refusal };
    const provider = subject.workspace?.provider ?? fallback;
    if (provider === undefined) return { ok: false, code: 'posture_no_sandbox' };
    const inBox = await ports.toolsInSandbox(subject.personalityId, provider);
    if (inBox === null) return { ok: false, code: 'posture_unknown' };
    return inBox ? { ok: true } : { ok: false, code: 'posture_local' };
  } catch {
    return { ok: false, code: 'posture_unknown' };
  }
}

/** The `MissionActGuardDeps.posture` function over `assertMissionPosture`. */
export function createMissionPosture(
  ports: MissionPosturePorts,
): (
  mission: { level: number; personalityId: string },
  charter: Pick<MissionCharter, 'workspace'>,
) => Promise<PostureResult> {
  return (mission, charter) =>
    assertMissionPosture(
      {
        level: mission.level,
        personalityId: mission.personalityId,
        workspace: charter.workspace,
      },
      ports,
    );
}

/**
 * The ACP runner names a mission may use, as the resolver reads them. Wiring binds ONLY the names
 * `registerAcpJobRunners` registered with the mission deps (it returns them), not
 * `JobRunnerRegistry.list()`, which also holds runners that cannot run a mission's agent.
 */
export interface CodingAgentRegistry {
  has(name: string): boolean;
}

export const DEFAULT_CODING_AGENT = 'claude';

/**
 * `workspace.coding_agent: ethos`: the built-in coder, an ordinary Ethos AgentLoop turn
 * (`{ kind: 'native' }`: the box-bound tools, the grant gate first) rather than an ACP runner. It
 * is never in the ACP registry (`registerAcpJobRunners` refuses an ACP runner with this name), and
 * the default coding agent stays `claude`.
 */
export const BUILTIN_CODING_AGENT = 'ethos';

export type CodingAgentResolution =
  | { ok: true; name: string }
  | { ok: false; code: 'coding_agent_unknown'; name: string };

/**
 * Which ACP runner a mission's code items use: `workspace.coding_agent`, default `claude` (DT24).
 * A name no registered runner has is `coding_agent_unknown`. Called at `MissionCharterService.save`
 * (through the `codingAgentRegistered` probe of `preflightMission`) and on every `MissionRunner.tick`
 * (a runner removed after save pauses the mission). Pinned by `mission-coding-agent.test.ts`.
 * Limitation: a name is checked against the registry, not against the binary: whether the runner
 * answers is the preflight `coding_agent` environment check.
 */
export function resolveMissionCodingAgent(
  charter: { workspace?: { coding_agent?: string | undefined } | undefined },
  registry: CodingAgentRegistry,
): CodingAgentResolution {
  const name = charter.workspace?.coding_agent ?? DEFAULT_CODING_AGENT;
  if (name === BUILTIN_CODING_AGENT) return { ok: true, name };
  return registry.has(name)
    ? { ok: true, name }
    : { ok: false, code: 'coding_agent_unknown', name };
}
