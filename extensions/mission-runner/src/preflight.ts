import type { Constitution, MissionCharter } from '@ethosagent/types';
import {
  assertMissionPosture,
  BUILTIN_CODING_AGENT,
  charterPostureRefusal,
  DEFAULT_CODING_AGENT,
} from './act/posture';
import { checkCharterAgainstConstitution, parseCharter } from './charter';
import { type MissionSetupSettings, probe, setupChecks, skipped } from './preflight-setup';
import { parseMissionOwnerChannel } from './tell/reporter';

/**
 * Environment ports for the preflight checks. Wiring binds them (personality registry, key
 * resolver, judge config, Docker, port probe); tests pass fakes.
 */
export interface PreflightProbes {
  personalityExists(id: string): Promise<boolean>;
  /** The personality's LLM provider has a usable key. */
  llmKeyPresent(personalityId: string): Promise<boolean>;
  /** A judge from a different model family is in `goals.verifier.judge.models`. */
  hasCrossFamilyJudge(personalityId: string): Promise<boolean>;
  /**
   * Any judge at all sits on the goal verifier's panel for this personality (cross-family, or the worker's own
   * family under `sameFamily: allow`). `false`: rubric items are dropped at draft time (`goal_propose_checks`).
   * `null` or absent: cannot tell, no `judge_model` row.
   */
  hasJudge?(personalityId: string): Promise<boolean | null>;
  dockerRunning(): Promise<boolean>;
  portFree(port: number): Promise<boolean>;
  /**
   * The sandbox provider answers. `null` means this host cannot tell (the check is reported
   * `skipped` with a reason, never as a pass). Absent: no probe is wired (also `skipped`).
   */
  sandboxReachable?(provider: string): Promise<boolean | null>;
  /** The coding agent's runner is registered and its binary answers. `null`: cannot tell. */
  codingAgentInstalled?(name: string, personalityId?: string): Promise<boolean | null>;
  /** The owner-channel platform has an adapter configured. `null`: cannot tell. */
  ownerChannelConfigured?(platform: string): Promise<boolean | null>;
  /**
   * A runner with this name is registered (`resolveMissionCodingAgent`'s registry). In process, so
   * a save asks it too; `false` is `coding_agent_unknown`. `null` or absent: not checked.
   */
  codingAgentRegistered?(name: string): Promise<boolean | null>;
  /** The personality's file and shell tools run in the box on `provider`, not on the host. `null`: cannot tell. */
  personalityToolsInSandbox?(personalityId: string, provider: string): Promise<boolean | null>;
  /** The machine settings the setup checks read (`goals.verifier.*`, `execution.sandbox.workloads`, the registry). `null`: cannot tell. */
  setupSettings?(): Promise<MissionSetupSettings | null>;
  /** The git remote path exists on this machine. `null`: cannot tell. */
  gitRemoteExists?(remote: string): Promise<boolean | null>;
  /** The initiative is saved (the owner has created it). `null`: cannot tell. */
  initiativeSaved?(initiativeId: string): Promise<boolean | null>;
  /**
   * The host that runs this mission's ticks composed the version planner and the pre-mortem (the
   * think turn; `buildThinkParts`). `false` means no version is ever planned. `null`: cannot tell.
   */
  thinkPortsComposed?(): Promise<boolean | null>;
  /**
   * The host vet of `workspace.folder` (`vetWorkspaceFolder`, wiring; `claim: false`, so it changes nothing):
   * `{ ok: true }`, or the refusal with its code, message and fix. `null`: cannot tell.
   */
  workspaceFolder?(
    folder: string,
    o: { missionId: string; gitRemote?: string },
  ): Promise<WorkspaceFolderVerdict | null>;
  /** The granted `host:port`s the personality's network policy blocks; empty when none. `null`: cannot tell. */
  networkBlocked?(personalityId: string, hosts: readonly string[]): Promise<string[] | null>;
  /**
   * What closes a docker box's network whatever the charter says (G-MSN-WSNET, ADR 0017, explicit restrictions
   * win): the operator's egress ceiling or the personality's `safety.network`. `undefined`: nothing, or this
   * host cannot tell.
   */
  networkRestriction?(personalityId: string): Promise<NetworkRestriction | undefined>;
}

/** What restricts a mission box's network beyond the charter: the operator egress ceiling or the personality policy. */
export type NetworkRestriction = 'ceiling' | 'personality';

/** The wording for a `NetworkRestriction`: `who` is plain text (Runs-on), `key` the config key (preflight, in backticks). */
export const NETWORK_RESTRICTION_TEXT: Readonly<
  Record<NetworkRestriction, { who: string; key: string }>
> = {
  ceiling: { who: "the operator's egress ceiling", key: 'execution.sandbox.egress.allow' },
  personality: { who: "the personality's network policy", key: 'safety.network' },
};

export type WorkspaceFolderVerdict =
  | { ok: true }
  | { ok: false; code: string; message: string; fix: string };

export type PreflightCheckId =
  | 'schema'
  | 'personality'
  | 'llm_key'
  | 'judge_family'
  | 'judge_model'
  | 'sandbox_provider'
  | 'coding_agent'
  | 'local_deploy'
  | 'owner_channel'
  | 'initiative'
  | 'verifier_mode'
  | 'workloads'
  | 'git_remote'
  | 'merge_path'
  | 'check_image'
  | 'think_ports'
  | 'network'
  | 'workspace_folder'
  | 'workspace_folder_live'
  | 'workspace_network'
  | 'workspace_network_open';

export interface PreflightCheck {
  id: PreflightCheckId;
  /** `skipped`: this host could not honestly run the check; `message` says why. Never counts as a pass or a fail. */
  status: 'pass' | 'fail' | 'warn' | 'skipped';
  code?: string;
  message?: string;
  fix?: string;
}

export interface PreflightResult {
  /** False when any check failed; a warning does not fail. */
  ok: boolean;
  checks: PreflightCheck[];
  /** Set when the schema check passed. */
  charter?: MissionCharter;
}

export interface PreflightInput {
  yaml: string;
  constitution: Constitution;
  probes: PreflightProbes;
  /** false = only the checks a save runs (schema, ceilings, personality). */
  environment: boolean;
  defaultSandboxProvider?: string | undefined;
  /** Save-time clock for the `stop.ends_on` window; unset skips that check. */
  now?: Date | undefined;
  /** Host zone for `stop.ends_on` when the charter has no `cadence.timezone`. */
  timeZone?: string | undefined;
  /** Test seam for the level cap (`MAX_AVAILABLE_LEVEL`); production code leaves it unset. */
  maxAvailableLevel?: number | undefined;
}

/** Runs a three-valued probe: `true` pass, `false` fail, `null` or an unwired probe `skipped` with the reason. */
async function threeValued(
  id: PreflightCheckId,
  run: (() => Promise<boolean | null>) | undefined,
  messages: { unwired: string; cannotTell: string; fail: PreflightCheck },
): Promise<PreflightCheck> {
  if (run === undefined) return skipped(id, messages.unwired);
  const result = await probe(id, run);
  if ('check' in result) return result.check;
  if (result.value === null) return skipped(id, messages.cannotTell);
  return result.value ? { id, status: 'pass' } : messages.fail;
}

async function sandboxReachableCheck(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck> {
  if (charter.level === 0) {
    return skipped('sandbox_provider', 'level 0 plans only: no sandbox runs');
  }
  const provider = charter.workspace?.provider ?? input.defaultSandboxProvider;
  if (provider === undefined) {
    return skipped('sandbox_provider', 'no sandbox provider is set on the charter or the machine');
  }
  const reachable = input.probes.sandboxReachable;
  return threeValued('sandbox_provider', reachable && (() => reachable(provider)), {
    unwired: `no probe is wired for sandbox providers, so "${provider}" was not checked`,
    cannotTell: `this host cannot check whether "${provider}" is reachable; "ethos doctor" can`,
    fail: {
      id: 'sandbox_provider',
      status: 'fail',
      code: 'sandbox_unreachable',
      message: `sandbox provider "${provider}" is not reachable`,
      fix: 'configure the provider or start it, then re-run',
    },
  });
}

const POSTURE_FIX =
  'set workspace.provider to a sandbox provider (a cloud one, or sandbox-docker), never "local"';

// The posture is reported under the `sandbox_provider` check: it is the same question (where does
// code run?) and the check ids are the frozen web contract's (`MissionPreflightCheckSchema`).
const postureFailure = (code: string, message: string): PreflightCheck => ({
  id: 'sandbox_provider',
  status: 'fail',
  code,
  message,
  fix: POSTURE_FIX,
});

/** What the charter alone decides about the posture; `undefined` when nothing is wrong yet. */
function charterPostureFailure(
  charter: MissionCharter,
  input: PreflightInput,
): PreflightCheck | undefined {
  const refusal = charterPostureRefusal(
    charter.level,
    charter.workspace,
    input.defaultSandboxProvider,
  );
  if (refusal === null) return undefined;
  return postureFailure(
    refusal,
    refusal === 'posture_local'
      ? 'level 1 and up never runs on the host shell: the workspace provider is "local"'
      : 'level 1 and up needs a sandbox provider, and none is set',
  );
}

/**
 * The environment `sandbox_provider` check: the posture first (a local provider, or personality
 * tools on the host, fails), then whether the provider answers. A posture this host cannot tell
 * (`posture_unknown`) never turns a passing reachability into a clean pass: it is a `warn`.
 */
async function sandboxCheck(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck> {
  if (charter.level === 0) {
    return skipped('sandbox_provider', 'level 0 plans only: no sandbox runs');
  }
  // No provider anywhere: the schema check already failed on it; this one says why it did not probe.
  if ((charter.workspace?.provider ?? input.defaultSandboxProvider) === undefined) {
    return sandboxReachableCheck(charter, input);
  }
  const unregistered = await unregisteredProvider(charter, input);
  if (unregistered !== undefined) return unregistered;
  const posture = await postureOf(charter, input);
  if (posture.kind === 'fail') return posture.check;
  const reachable = await sandboxReachableCheck(charter, input);
  if (posture.kind === 'unknown' && reachable.status === 'pass') {
    return {
      id: 'sandbox_provider',
      status: 'warn',
      message: `this host cannot tell whether "${charter.personality}" runs its tools in the sandbox; a level ${charter.level} mission refuses to act until that is known`,
      fix: 'wire the personality-tools probe, or run "ethos doctor"',
    };
  }
  return reachable;
}

/**
 * A provider name no sandbox registry has (`sandbox-docker`, a typo): every box exec is refused, so
 * the mission could never act. The fix names the registered name it most likely meant. `undefined`
 * when the name is registered, is the host (`local`: the posture check owns it) or this host cannot list them.
 */
async function unregisteredProvider(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck | undefined> {
  const provider = charter.workspace?.provider ?? input.defaultSandboxProvider;
  if (provider === undefined || provider === 'local' || input.probes.setupSettings === undefined) {
    return undefined;
  }
  const result = await probe(
    'sandbox_provider',
    async () => (await input.probes.setupSettings?.()) ?? null,
  );
  if ('check' in result) return result.check;
  const names = result.value?.sandboxProviders;
  if (names === undefined || names.includes(provider)) return undefined;
  const close = names.find((n) => provider.includes(n));
  return {
    id: 'sandbox_provider',
    status: 'fail',
    code: 'sandbox_provider_unknown',
    message: `sandbox provider "${provider}" is not registered`,
    fix:
      close === undefined
        ? `set workspace.provider to one of: ${names.join(', ')} ("${provider}" is not a registered sandbox provider)`
        : `set workspace.provider to "${close}" ("${provider}" is not a registered sandbox provider)`,
  };
}

async function postureOf(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<{ kind: 'ok' | 'unknown' } | { kind: 'fail'; check: PreflightCheck }> {
  const toolsInSandbox = input.probes.personalityToolsInSandbox;
  const result = await assertMissionPosture(
    { level: charter.level, personalityId: charter.personality, workspace: charter.workspace },
    {
      defaultSandboxProvider: async () => input.defaultSandboxProvider,
      toolsInSandbox: async (personalityId, provider) =>
        toolsInSandbox === undefined ? null : toolsInSandbox(personalityId, provider),
    },
  );
  if (result.ok) return { kind: 'ok' };
  if (result.code === 'posture_unknown') return { kind: 'unknown' };
  return {
    kind: 'fail',
    check: postureFailure(
      result.code,
      result.code === 'posture_local'
        ? `"${charter.personality}" would run its tools on the host, not in the sandbox`
        : 'level 1 and up needs a sandbox provider, and none is set',
    ),
  };
}

/** A level 1+ charter whose coding agent no registered runner has; `undefined` when fine or not checkable. */
async function registryFailure(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck | undefined> {
  const registered = input.probes.codingAgentRegistered;
  if (charter.level === 0 || registered === undefined) return undefined;
  const name = charter.workspace?.coding_agent ?? DEFAULT_CODING_AGENT;
  // The built-in coder is no ACP runner, so no registry holds it (`resolveMissionCodingAgent`).
  if (name === BUILTIN_CODING_AGENT) return undefined;
  const result = await probe('coding_agent', () => registered(name));
  if ('check' in result) return result.check;
  if (result.value !== false) return undefined;
  return {
    id: 'coding_agent',
    status: 'fail',
    code: 'coding_agent_unknown',
    message: `coding agent "${name}": no registered runner has that name`,
    fix: `register a "${name}" runner under background.acp.agents, or set workspace.coding_agent to a registered one`,
  };
}

async function codingAgentCheck(
  charter: MissionCharter,
  input: PreflightInput,
  registryFailed?: PreflightCheck,
): Promise<PreflightCheck> {
  if (charter.level === 0) {
    return skipped('coding_agent', 'level 0 plans only: no coding agent runs');
  }
  if (registryFailed !== undefined) return registryFailed;
  const name = charter.workspace?.coding_agent ?? DEFAULT_CODING_AGENT;
  const installed = input.probes.codingAgentInstalled;
  const builtin = name === BUILTIN_CODING_AGENT;
  return threeValued('coding_agent', installed && (() => installed(name, charter.personality)), {
    unwired: `no probe is wired for coding agents, so "${name}" was not checked`,
    cannotTell: `this host cannot tell whether the "${name}" runner is installed`,
    fail: {
      id: 'coding_agent',
      status: 'fail',
      code: 'coding_agent_unknown',
      message: builtin
        ? `coding agent "${name}": personality "${charter.personality}" has no terminal tool`
        : `coding agent "${name}": runner not installed`,
      fix: builtin
        ? `add terminal to the "${charter.personality}" toolset, or set workspace.coding_agent to an ACP runner`
        : `install the "${name}" runner (for claude: install Claude Code), then re-run`,
    },
  });
}

async function ownerChannelCheck(platform: string, input: PreflightInput): Promise<PreflightCheck> {
  const configured = input.probes.ownerChannelConfigured;
  return threeValued('owner_channel', configured && (() => configured(platform)), {
    unwired: `no probe is wired for channels, so "${platform}" was not checked`,
    cannotTell: `this host cannot tell whether a "${platform}" adapter is configured`,
    fail: {
      id: 'owner_channel',
      status: 'fail',
      code: 'owner_channel_not_configured',
      message: `no "${platform}" adapter is configured, so reports to it cannot be sent`,
      fix: `configure ${platform} (ethos setup), or set delivery.owner_channel to local`,
    },
  });
}

const ownerChannelOf = (charter: MissionCharter) =>
  charter.delivery === undefined ? null : parseMissionOwnerChannel(charter.delivery.owner_channel);

/**
 * The one set of checks behind `ethos missions preflight`, the web "Check setup" button and
 * `MissionCharterService.save`, so they cannot drift. A failed schema check stops the rest (there
 * is no charter to check); an unknown personality skips the checks that need one. A check this
 * host cannot honestly run is `skipped` with its reason (never a pass). `sandbox_provider` also
 * carries the posture (`assertMissionPosture`: level 1 and up, never the host shell) and `coding_agent` first asks the
 * registry (`codingAgentRegistered`, the same answer `resolveMissionCodingAgent` gives), then the
 * binary probe. A save (`environment: false`) runs the posture's charter part and the registry
 * check and reports only their failures.
 * Pinned by `__tests__/mission-preflight.test.ts`.
 */
export async function preflightMission(input: PreflightInput): Promise<PreflightResult> {
  const checks: PreflightCheck[] = [];
  const parsed = parseCharter(input.yaml);
  if (!parsed.ok) {
    const first = parsed.issues[0];
    checks.push({
      id: 'schema',
      status: 'fail',
      code: first?.code ?? 'invalid',
      message: parsed.issues.map((i) => `${i.path}: ${i.message}`).join('; '),
      fix: 'fix the key named in the message',
    });
    return { ok: false, checks };
  }
  const charter = parsed.charter;
  const ceilings = checkCharterAgainstConstitution(charter, input.constitution, {
    defaultSandboxProvider: input.defaultSandboxProvider,
    now: input.now,
    timeZone: input.timeZone,
    maxAvailableLevel: input.maxAvailableLevel,
  });
  if (ceilings.length > 0) {
    checks.push({
      id: 'schema',
      status: 'fail',
      code: ceilings[0]?.code,
      message: ceilings.map((i) => `${i.code}: ${i.message}`).join('; '),
      fix: 'lower the charter or raise the ceiling in constitution.yaml missions',
    });
  } else {
    checks.push({ id: 'schema', status: 'pass' });
  }

  const known = await input.probes.personalityExists(charter.personality);
  checks.push(
    known
      ? { id: 'personality', status: 'pass' }
      : {
          id: 'personality',
          status: 'fail',
          code: 'personality_unknown',
          message: `personality "${charter.personality}" is not installed`,
          fix: 'install it or pick another personality',
        },
  );

  if (input.environment && known) {
    const key = await probe('llm_key', () => input.probes.llmKeyPresent(charter.personality));
    checks.push(
      'check' in key
        ? key.check
        : key.value
          ? { id: 'llm_key', status: 'pass' }
          : {
              id: 'llm_key',
              status: 'fail',
              code: 'llm_key_missing',
              message: `no LLM key for "${charter.personality}"`,
              fix: "add the key for that personality's provider",
            },
    );
    const judge = await probe('judge_family', () =>
      input.probes.hasCrossFamilyJudge(charter.personality),
    );
    // Always a warning: a charter does not say whether its goals will have rubric items, so failing
    // would block every single-family setup even when all checks are commands. The live blocked
    // reason `verifier_unverifiable` (tell/blocked.ts) shows the case at run time with a fix.
    checks.push(
      'check' in judge
        ? judge.check
        : judge.value
          ? { id: 'judge_family', status: 'pass' }
          : {
              id: 'judge_family',
              status: 'warn',
              message:
                'no judge from a different model family; rubric items, if any, will be unverifiable, and the mission will show it while it runs',
              fix: 'add a judge from another model family to goals.verifier.judge.models in config.yaml (a modelRegistry alias, for example: goals.verifier.judge.models: gpt-review)',
            },
    );

    const hasJudge = input.probes.hasJudge;
    if (hasJudge !== undefined) {
      const any = await probe('judge_model', () => hasJudge(charter.personality));
      if ('check' in any) checks.push(any.check);
      else if (any.value === true) checks.push({ id: 'judge_model', status: 'pass' });
      else if (any.value === false) {
        checks.push({
          id: 'judge_model',
          status: 'warn',
          code: 'judge_model_missing',
          message: 'no judge model: written criteria are dropped and the checks alone decide',
          fix: 'configure a judge model for this personality',
        });
      }
    }
  }

  // A bad ceiling already failed the schema check (it covers a missing provider), so the posture and
  // registry checks add nothing then.
  const sound = ceilings.length === 0;
  const registryFailed = sound ? await registryFailure(charter, input) : undefined;
  if (input.environment && known) {
    checks.push(
      await sandboxCheck(charter, input),
      await codingAgentCheck(charter, input, registryFailed),
      ...(await setupChecks(charter, input)),
    );
  } else if (sound) {
    // A save runs only what the charter and the in-process registry decide: failures, never passes.
    const postureFailed = charterPostureFailure(charter, input);
    if (postureFailed !== undefined) checks.push(postureFailed);
    if (registryFailed !== undefined) checks.push(registryFailed);
  }

  const ports = (charter.grant.deploy ?? []).flatMap((d) => ('local' in d ? [d.local.port] : []));
  if (input.environment && ports.length > 0) {
    const docker = await probe('local_deploy', () => input.probes.dockerRunning());
    if ('check' in docker) {
      checks.push(docker.check);
    } else if (!docker.value) {
      checks.push({
        id: 'local_deploy',
        status: 'fail',
        code: 'docker_not_running',
        message: 'Docker is not running',
        fix: 'start Docker, then re-run',
      });
    } else {
      const busy: number[] = [];
      let probeFailed: PreflightCheck | undefined;
      for (const p of ports) {
        const free = await probe('local_deploy', () => input.probes.portFree(p));
        if ('check' in free) probeFailed ??= free.check;
        else if (!free.value) busy.push(p);
      }
      checks.push(
        probeFailed !== undefined
          ? probeFailed
          : busy.length === 0
            ? { id: 'local_deploy', status: 'pass' }
            : {
                id: 'local_deploy',
                status: 'fail',
                code: 'port_in_use',
                message: `port ${busy.join(', ')} in use`,
                fix: 'free the port, then re-run',
              },
      );
    }
  }

  const channel = input.environment ? ownerChannelOf(charter) : null;
  if (channel !== null && channel.kind === 'external') {
    checks.push(await ownerChannelCheck(channel.platform, input));
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return ok ? { ok, checks, charter } : { ok, checks };
}
