import type { Constitution, MissionCharter } from '@ethosagent/types';
import { checkCharterAgainstConstitution, parseCharter } from './charter';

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
}

export type PreflightCheckId =
  | 'schema'
  | 'personality'
  | 'llm_key'
  | 'judge_family'
  | 'local_deploy';

export interface PreflightCheck {
  id: PreflightCheckId;
  status: 'pass' | 'fail' | 'warn';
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

/**
 * The one set of checks behind `ethos missions preflight`, the web "Check setup" button and
 * `MissionCharterService.save`, so they cannot drift. A failed schema check stops the rest (there
 * is no charter to check); an unknown personality skips the checks that need one. The posture
 * and coding-agent checks arrive with Task 2.4.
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

  const ok = checks.every((c) => c.status !== 'fail');
  return ok ? { ok, checks, charter } : { ok, checks };
}
