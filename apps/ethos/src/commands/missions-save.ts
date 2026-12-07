import { EthosError } from '@ethosagent/types';
import type { MissionsRuntime } from '@ethosagent/wiring';
import type { MissionsCommandDeps, MissionsOutput } from './missions';

// `ethos missions save <charter.yaml> [--confirm-widen]`: the owner saves a charter from the terminal,
// as actor `cli`, through `MissionsRuntime.save` (the one path the web `missions.charterSave` runs, with
// the same `confirmWiden` rule: a save that widens an EXISTING mission is refused
// `widening_needs_confirmation` until the flag is given; a new draft needs none). The actor is set HERE and
// nowhere else; there is no flag that names one. Refused from an agent's shell through the `guard` the
// caller passes (`agentShellGuard`; `missions-cli-save.test.ts`, "from an agent shell"): an agent that
// could save a charter could rewrite the limits it runs under. Split from missions.ts for its size limit.

export type SaveCommandDeps = Pick<MissionsCommandDeps, 'storage'> & {
  missions: Pick<MissionsRuntime, 'save'>;
};

/** What a refused save is on the terminal. A held lock is retryable. */
function saveRefused(code: string, message: string): never {
  if (code === 'missions_busy') {
    throw new EthosError({
      code: 'DB_BUSY',
      cause: 'another Ethos process is writing missions (a tick, a save or a state change)',
      action: 'Wait a few seconds and run the command again.',
    });
  }
  if (code === 'owner_required' || code === 'widening_requires_owner') {
    throw new EthosError({
      code: 'FORBIDDEN',
      cause: `${code}: ${message}`,
      action: 'Run this from the terminal or the web admin session.',
      details: { reason: code },
    });
  }
  throw new EthosError({
    code: 'INVALID_INPUT',
    cause: `${code}: ${message}`,
    action:
      code === 'widening_needs_confirmation'
        ? 'Nothing was changed. Read what widens with "ethos missions preflight <charter.yaml>", then save again with --confirm-widen.'
        : 'Nothing was changed. Check the file with "ethos missions preflight <charter.yaml>".',
    details: { reason: code },
  });
}

export async function runSaveVerb(
  positionals: readonly string[],
  confirmWiden: boolean,
  deps: SaveCommandDeps,
  guard: (what: string) => void,
): Promise<MissionsOutput> {
  guard('saving a charter');
  const file = positionals[0];
  if (file === undefined) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'save needs a charter file',
      action: 'Usage: ethos missions save <charter.yaml> [--confirm-widen] [--json]',
    });
  }
  const yaml = await deps.storage.read(file);
  if (yaml === null) {
    throw new EthosError({
      code: 'FILE_NOT_FOUND',
      cause: `${file} does not exist`,
      action: 'Pass the path of a charter.yaml.',
    });
  }
  const result = await deps.missions.save({
    yaml,
    actor: { id: 'cli' },
    ...(confirmWiden ? { confirmWiden: true } : {}),
  });
  if (!result.ok) saveRefused(result.code, result.message);
  const { mission } = result;
  return {
    lines: [
      `${mission.id}: saved (${mission.state})`,
      `Charter sha: ${result.charterSha256}`,
      ...(result.diff.widens.length > 0 ? [`Widened: ${result.diff.widens.join(', ')}`] : []),
    ],
    data: {
      mission: { id: mission.id, state: mission.state, personalityId: mission.personalityId },
      charterSha256: result.charterSha256,
      created: result.created,
      diff: result.diff,
    },
  };
}
