import type { MissionCharter } from '@ethosagent/types';
import { workspaceNetworkOf } from './charter';
import {
  NETWORK_RESTRICTION_TEXT,
  type PreflightCheck,
  type PreflightCheckId,
  type PreflightInput,
} from './preflight';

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

/** The only sandbox provider that mounts `workspace.folder` (`execution-docker-box`'s `workspaceMount`). */
const FOLDER_PROVIDER = 'docker';

/**
 * `workspace_folder` (G-MSN-WSFOLDER): the host vet of the folder the box mounts, and the standing
 * `workspace_folder_live` warning. Both only for a charter that sets `workspace.folder`. A folder on any
 * provider but `docker` would silently not be mounted, so it fails. The vet is a probe
 * (`vetWorkspaceFolder`, `claim: false`): its refusal keeps its code and Fix line.
 */
async function workspaceFolderChecks(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck[]> {
  const folder = charter.workspace?.folder;
  if (folder === undefined) return [];
  const provider = charter.workspace?.provider ?? input.defaultSandboxProvider;
  const remote = charter.grant.git?.remote;
  const vet = input.probes.workspaceFolder;
  let main: PreflightCheck;
  if (provider !== undefined && provider !== FOLDER_PROVIDER) {
    main = {
      id: 'workspace_folder',
      status: 'fail',
      code: 'workspace_folder_provider',
      message: `workspace.folder is set but the sandbox provider is "${provider}", and only "${FOLDER_PROVIDER}" mounts it`,
      fix: `set workspace.provider: ${FOLDER_PROVIDER} in the charter, or remove workspace.folder`,
    };
  } else {
    const r = await ask(
      'workspace_folder',
      vet &&
        (() => vet(folder, { missionId: charter.id, ...(remote ? { gitRemote: remote } : {}) })),
      'no probe is wired for the workspace folder, so it was not checked',
    );
    if ('check' in r) main = r.check;
    else if (r.value === null) {
      main = skipped('workspace_folder', 'this host cannot check the workspace folder');
    } else if (r.value.ok) main = pass('workspace_folder');
    else {
      main = {
        id: 'workspace_folder',
        status: 'fail',
        code: r.value.code,
        message: r.value.message,
        fix: r.value.fix,
      };
    }
  }
  return [
    main,
    {
      id: 'workspace_folder_live',
      status: 'warn',
      code: 'workspace_folder_live',
      message: `the agent writes straight into ${folder}, including files an IDE, git, direnv or npm runs on its own (.git, .envrc, .vscode/tasks.json, package.json scripts); opening the folder in an IDE that auto-runs tasks, or running git, direnv or npm there, runs what the agent wrote, as you`,
      fix: `to look at the code safely, clone the granted git remote${remote ? ` (${remote})` : ''} instead; if you do open ${folder}, turn auto-run off first and read .git, .envrc and package.json before running anything`,
    },
  ];
}

/**
 * `workspace_network_open` / `workspace_network` (G-MSN-WSNET, ADR 0017), only for a docker box (the one
 * provider `workspace.network` governs). The box is open by default, so the standing warning is about the open
 * network and the metadata address; an explicit `none` warns about the other cost, failing package installs.
 * Both are warnings: the owner chose the value or the default, and neither stops the mission.
 */
async function workspaceNetworkChecks(
  charter: MissionCharter,
  input: PreflightInput,
): Promise<PreflightCheck[]> {
  const provider = charter.workspace?.provider ?? input.defaultSandboxProvider;
  if (provider !== FOLDER_PROVIDER) return [];
  // Explicit restrictions win over the open default (review M1): the box is closed whatever the charter says.
  const why = await input.probes.networkRestriction?.(charter.personality).catch(() => undefined);
  if (workspaceNetworkOf(charter) === 'open' && why !== undefined) {
    const t = NETWORK_RESTRICTION_TEXT[why];
    return [
      {
        id: 'workspace_network',
        status: 'warn',
        code: 'workspace_network',
        message: `The box has no network because ${t.who} (\`${t.key}\`) restricts it; package installs fail.`,
        fix: `to let the box reach the internet, lift the restriction in \`${t.key}\`; a change takes effect when the box next starts (a running box keeps its network until it stops)`,
      },
    ];
  }
  if (workspaceNetworkOf(charter) === 'none') {
    return [
      {
        id: 'workspace_network',
        status: 'warn',
        code: 'workspace_network',
        message:
          'the box has no network: package installs (npm, pip) and downloads fail, so a mission that needs packages cannot build',
        fix: 'if the mission needs packages, set workspace.network: open in the charter (or remove the line, open is the default); only the owner can loosen it, and a change takes effect when the box next starts (a running box keeps its network until it stops)',
      },
    ];
  }
  return [
    {
      id: 'workspace_network_open',
      status: 'warn',
      code: 'workspace_network_open',
      message:
        'the box can reach the internet, including the cloud metadata address. Fine on a laptop; on a cloud VM it can read the instance credentials',
      fix: 'on a cloud VM set workspace.network: none in the charter; on a laptop no action is needed',
    },
  ];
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
  out.push(...(await workspaceFolderChecks(charter, input)));
  out.push(...(await workspaceNetworkChecks(charter, input)));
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
