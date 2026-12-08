import type { MissionCharter } from '@ethosagent/types';
import type { PreflightCheck, PreflightCheckId, PreflightInput } from './preflight';

/**
 * The machine settings the setup checks read (`PreflightProbes.setupSettings`). Wiring fills them
 * from the loaded config, so an edit shows on the next check.
 */
export interface MissionSetupSettings {
  /** `goals.verifier.*`. */
  verifier: {
    mode: 'off' | 'optional' | 'required';
    /** `goals.verifier.personalities`; empty means every personality. */
    personalities: readonly string[];
    /** `goals.verifier.image`, when set. */
    image: string | undefined;
  };
  /** `execution.sandbox.workloads` lists `goals` (or is unset, which means all four kinds). */
  goalsInSandbox: boolean;
  /** The names a charter's `workspace.provider` may take. */
  sandboxProviders: readonly string[];
}

const PINNED_IMAGE = /@sha256:[0-9a-f]{64}$/;

export const skipped = (id: PreflightCheckId, message: string): PreflightCheck => ({
  id,
  status: 'skipped',
  message,
});
const pass = (id: PreflightCheckId): PreflightCheck => ({ id, status: 'pass' });

/**
 * Runs one environment probe. A probe that throws (an unwired one says `environment_probe_unwired`)
 * becomes a failed check instead of aborting the whole preflight (`mission-preflight.test.ts`).
 */
export async function probe<T>(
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
        // One line of at most 200 characters (`oneLine`): a probe's error can be a stack or a command's output.
        message: oneLine(message),
        fix: unwired
          ? 'this check is wired with the setup surface'
          : 'check the environment, then re-run',
      },
    };
  }
}

/** `probe`, or a `skipped` check with `unwired` when the host wires no probe at all. */
async function ask<T>(
  id: PreflightCheckId,
  run: (() => Promise<T>) | undefined,
  unwired: string,
): Promise<{ value: T } | { check: PreflightCheck }> {
  return run === undefined ? { check: skipped(id, unwired) } : probe(id, run);
}

const MAX_PROBE_ERROR_CHARS = 200;

/** Newlines and runs of blanks collapsed to one space, cut at `MAX_PROBE_ERROR_CHARS` with an ellipsis. */
function oneLine(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > MAX_PROBE_ERROR_CHARS ? `${one.slice(0, MAX_PROBE_ERROR_CHARS)}…` : one;
}

/** The settings-backed checks: verifier, check image, workloads. Level 1 and up only. */
function settingsChecks(charter: MissionCharter, s: MissionSetupSettings): PreflightCheck[] {
  const out: PreflightCheck[] = [];
  const { level, personality } = charter;
  if (level >= 2) {
    const { mode, personalities, image } = s.verifier;
    if (mode === 'off') {
      out.push({
        id: 'verifier_mode',
        status: 'fail',
        code: 'verifier_off',
        message: `goals.verifier.mode is off, so a level ${level} mission cannot verify what it builds`,
        fix: `set goals.verifier.mode: required and goals.verifier.personalities: ${personality} in config.yaml (other personalities are unaffected)`,
      });
    } else if (personalities.length > 0 && !personalities.includes(personality)) {
      out.push({
        id: 'verifier_mode',
        status: 'fail',
        code: 'verifier_personality',
        message: `goals.verifier.personalities does not list "${personality}", so its goals are not verified`,
        fix: `add ${personality} to goals.verifier.personalities in config.yaml`,
      });
    } else {
      out.push(pass('verifier_mode'));
    }
    if (mode !== 'off') {
      out.push(
        image !== undefined && PINNED_IMAGE.test(image)
          ? pass('check_image')
          : {
              id: 'check_image',
              status: 'warn',
              code: 'check_image_unpinned',
              message: 'the check image is not set to a pinned digest, so checks cannot run',
              fix: 'set goals.verifier.image: <image>@sha256:<64 hex digest> in config.yaml',
            },
      );
    }
  }
  out.push(
    s.goalsInSandbox
      ? pass('workloads')
      : {
          id: 'workloads',
          status: 'fail',
          code: 'workloads_lack_goals',
          message:
            'execution.sandbox.workloads leaves goals out, so a mission goal would run on the host',
          fix: 'add goals to execution.sandbox.workloads in config.yaml (for example: goals,evals,jobs,chat)',
        },
  );
  return out;
}

/** The charter-and-probe checks: git remote, merge path, initiatives, network. */
async function charterChecks(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck[]> {
  const out: PreflightCheck[] = [];
  const { probes } = input;
  const git = charter.grant.git;
  if (git?.remote.startsWith('/')) {
    const exists = probes.gitRemoteExists;
    const r = await ask(
      'git_remote',
      exists && (() => exists(git.remote)),
      `no probe is wired for git remotes, so "${git.remote}" was not checked`,
    );
    if ('check' in r) out.push(r.check);
    else if (r.value === null) {
      out.push(skipped('git_remote', `this host cannot tell whether "${git.remote}" exists`));
    } else if (r.value || git.create === true) {
      out.push(pass('git_remote'));
    } else {
      out.push({
        id: 'git_remote',
        status: 'fail',
        code: 'git_remote_missing',
        message: `the git remote "${git.remote}" does not exist`,
        fix: `create the repository (git init --bare ${git.remote}), or set grant.git.create: true in the charter`,
      });
    }
  }
  if (charter.level >= 2) {
    out.push(
      charter.grant.git !== undefined || charter.grant.github !== undefined
        ? pass('merge_path')
        : {
            id: 'merge_path',
            status: 'fail',
            code: 'merge_path_missing',
            message: `a level ${charter.level} mission lands its work by merging, and the grant has nowhere to merge`,
            fix: 'add grant.git.remote (a repository path) or grant.github (org and repos) to the charter',
          },
    );
  }
  const unsaved: string[] = [];
  let initiativeSkip: PreflightCheck | undefined;
  for (const id of charter.initiatives ?? []) {
    const saved = probes.initiativeSaved;
    const r = await ask(
      'initiative',
      saved && (() => saved(id)),
      `no probe is wired for initiatives, so "${id}" was not checked`,
    );
    if ('check' in r) initiativeSkip ??= r.check;
    else if (r.value === null) {
      initiativeSkip ??= skipped('initiative', `this host cannot tell whether "${id}" is saved`);
    } else if (!r.value) unsaved.push(id);
  }
  if ((charter.initiatives ?? []).length > 0) {
    const first = unsaved[0];
    if (initiativeSkip !== undefined && unsaved.length === 0) out.push(initiativeSkip);
    else if (first === undefined) out.push(pass('initiative'));
    else {
      out.push({
        id: 'initiative',
        status: 'warn',
        code: 'initiative_not_saved',
        message: `linked initiative ${unsaved.map((i) => `"${i}"`).join(', ')} is not saved, so its ideas never reach the mission`,
        fix: `save initiative "${first}" (ethos initiatives), or remove it from initiatives in the charter`,
      });
    }
  }
  const hosts = charter.grant.network?.allow ?? [];
  if (hosts.length > 0) {
    const blocked = probes.networkBlocked;
    const r = await ask(
      'network',
      blocked && (() => blocked(charter.personality, hosts)),
      'no probe is wired for personality network policy, so the granted hosts were not checked',
    );
    if ('check' in r) out.push(r.check);
    else if (r.value === null) {
      out.push(skipped('network', 'this host cannot read the personality network policy'));
    } else if (r.value.length === 0) {
      out.push(pass('network'));
    } else {
      const list = r.value.join(', ');
      out.push({
        id: 'network',
        status: 'warn',
        code: 'network_blocked',
        message: `the ${charter.personality} personality's network policy blocks ${list}, which the grant needs`,
        fix: `set safety.network.allow_private_urls: true in the ${charter.personality} personality config.yaml (it applies to every turn of that personality, not only this mission), and list ${list} under safety.network.allow if that list is set`,
      });
    }
  }
  return out;
}

/**
 * `think_ports`: a level 1+ mission plans each version through the host's planning turn. A host that
 * did not compose it never plans, so the mission would sit locked with nothing to do. There is no
 * config key for it: the host that runs ticks composes it, so the fix is where to run the mission.
 */
async function thinkPortsCheck(input: PreflightInput): Promise<PreflightCheck> {
  const r = await ask(
    'think_ports',
    input.probes.thinkPortsComposed,
    'this host does not say whether version planning is available, so it was not checked',
  );
  if ('check' in r) return r.check;
  if (r.value === null) {
    return skipped('think_ports', 'this host cannot tell whether version planning is available');
  }
  if (r.value) return pass('think_ports');
  return {
    id: 'think_ports',
    status: 'fail',
    code: 'think_ports_missing',
    message:
      'this host cannot plan versions, so the mission would never get past its first version',
    fix: 'run the mission from the host that runs your agent (`ethos serve`); a one-off command has no planning turn and no config key adds one',
  };
}

/**
 * The environment checks that catch a mission that could never start or progress: each names the
 * config key and value that fixes it (`mission-preflight-stall.test.ts`). Run only with
 * `environment: true`; a probe this host does not wire is `skipped` with the reason.
 */
export async function setupChecks(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck[]> {
  const out = await charterChecks(charter, input);
  if (charter.level >= 1) out.push(await thinkPortsCheck(input));
  if (charter.level >= 1) {
    const probe = input.probes.setupSettings;
    const r = await ask(
      'workloads',
      probe,
      'no probe is wired for machine settings, so the verifier and workloads were not checked',
    );
    const ids: PreflightCheckId[] =
      charter.level >= 2 ? ['verifier_mode', 'workloads'] : ['workloads'];
    if ('check' in r) {
      for (const id of ids) out.push({ ...r.check, id });
    } else if (r.value === null) {
      for (const id of ids) out.push(skipped(id, 'this host cannot read the config'));
    } else {
      out.push(...settingsChecks(charter, r.value));
    }
  }
  return out;
}
