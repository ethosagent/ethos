import type { Constitution, MissionCharter } from '@ethosagent/types';
import { checkCharterAgainstConstitution, parseCharter } from './charter';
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
  dockerRunning(): Promise<boolean>;
  portFree(port: number): Promise<boolean>;
  /**
   * The sandbox provider answers. `null` means this host cannot tell (the check is reported
   * `skipped` with a reason, never as a pass). Absent: no probe is wired (also `skipped`).
   */
  sandboxReachable?(provider: string): Promise<boolean | null>;
  /** The coding agent's runner is registered and its binary answers. `null`: cannot tell. */
  codingAgentInstalled?(name: string): Promise<boolean | null>;
  /** The owner-channel platform has an adapter configured. `null`: cannot tell. */
  ownerChannelConfigured?(platform: string): Promise<boolean | null>;
}

export type PreflightCheckId =
  | 'schema'
  | 'personality'
  | 'llm_key'
  | 'judge_family'
  | 'sandbox_provider'
  | 'coding_agent'
  | 'local_deploy'
  | 'owner_channel';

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

/**
 * Runs one environment probe. A probe that throws (an unwired one says `environment_probe_unwired`)
 * becomes a failed check instead of aborting the whole preflight (`mission-preflight.test.ts`).
 */
async function probe<T>(
  id: PreflightCheckId,
  run: () => Promise<T>,
): Promise<{ value: T } | { check: PreflightCheck }> {
  try {
    return { value: await run() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const unwired = message.startsWith('environment_probe_unwired');
    return {
      check: {
        id,
        status: 'fail',
        code: unwired ? 'environment_probe_unwired' : 'environment_probe_failed',
        message,
        fix: unwired
          ? 'this check is wired with the setup surface'
          : 'check the environment, then re-run',
      },
    };
  }
}

const skipped = (id: PreflightCheckId, message: string): PreflightCheck => ({
  id,
  status: 'skipped',
  message,
});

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

async function sandboxCheck(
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

async function codingAgentCheck(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck> {
  if (charter.level === 0) {
    return skipped('coding_agent', 'level 0 plans only: no coding agent runs');
  }
  const name = charter.workspace?.coding_agent ?? 'claude';
  const installed = input.probes.codingAgentInstalled;
  return threeValued('coding_agent', installed && (() => installed(name)), {
    unwired: `no probe is wired for coding agents, so "${name}" was not checked`,
    cannotTell: `this host cannot tell whether the "${name}" runner is installed`,
    fail: {
      id: 'coding_agent',
      status: 'fail',
      code: 'coding_agent_unknown',
      message: `coding agent "${name}": runner not installed`,
      fix: `install the "${name}" runner (for claude: install Claude Code), then re-run`,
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
 * host cannot honestly run is `skipped` with its reason (never a pass). `assertMissionPosture` and
 * the registry-backed `resolveMissionCodingAgent` arrive with Task 2.4; until then `sandbox_provider`
 * and `coding_agent` are the environment probes' answer.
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
    checks.push(
      'check' in judge
        ? judge.check
        : judge.value
          ? { id: 'judge_family', status: 'pass' }
          : {
              id: 'judge_family',
              status: 'warn',
              message:
                'no judge from a different model family; rubric items will be "unverifiable"',
              fix: 'add a judge to goals.verifier.judge.models',
            },
    );
  }

  if (input.environment && known) {
    checks.push(await sandboxCheck(charter, input), await codingAgentCheck(charter, input));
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
