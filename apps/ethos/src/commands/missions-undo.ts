import { EthosError } from '@ethosagent/types';
import {
  type MissionsRuntime,
  moveMissionLevel,
  redoRefusal,
  undoRefusal,
} from '@ethosagent/wiring';
import type { MissionsCommandDeps, MissionsOutput } from './missions';

// `ethos missions undo <id> <actionId>`, `promote <id>` and `demote <id>` (plan missions Task 3.4).
// Each is the operation the web runs (`missions.undo`, `missions.promote`, `missions.demote`) and
// the chat Undo tap runs (`MissionsRuntime.undoAction`): the ledger's own undo
// (`MissionActionLedger.undo`) and `moveMissionLevel`; this file adds no second path. The actor is
// `cli`, set here and nowhere else. All three are the owner's: an agent that could undo or raise a
// level could reverse the evidence or widen itself, so they refuse from an agent's shell through
// the `guard` the caller passes (`agentShellGuard`; `missions-cli-undo.test.ts` "from an agent
// shell"). Split from missions.ts for its size limit.

export type UndoCommandDeps = Pick<MissionsCommandDeps, 'storage' | 'dataDir'> & {
  missions: Pick<MissionsRuntime, 'open' | 'transition' | 'save' | 'undoAction' | 'redoAction'>;
};

const invalid = (cause: string, action: string): EthosError =>
  new EthosError({ code: 'INVALID_INPUT', cause, action });

const busy = (): EthosError =>
  new EthosError({
    code: 'DB_BUSY',
    cause: 'another Ethos process is writing missions (a tick, a save or a state change)',
    action: 'Wait a few seconds and run the command again.',
  });

const notFound = (cause: string, action: string): EthosError =>
  new EthosError({ code: 'NOT_FOUND', cause, action });

/** Throws the EthosError for a refused undo or redo; `Nothing was changed` holds for every refusal before an effect. */
function undoRefused(code: string, missionId: string, redo = false): never {
  const r = redo ? redoRefusal(code) : undoRefusal(code);
  const action =
    r.kind === 'forbidden'
      ? 'Run this from the terminal or the web admin session.'
      : `Nothing was changed. See the actions with "ethos missions export ${missionId}".`;
  if (r.kind === 'not_found') throw notFound(r.message, action);
  throw new EthosError({
    code: r.kind === 'forbidden' ? 'FORBIDDEN' : 'INVALID_INPUT',
    cause: `${r.reason}: ${r.message}`,
    action,
    details: { reason: r.reason },
  });
}

/**
 * `ethos missions resume-class <id> <class>`: the owner lifts the circuit breaker's pause on one
 * action class, as actor `cli` (`MissionsRuntime.resumeClass`, the path `missions.resumeClass` runs).
 * Refused from an agent shell through `guard` (`missions-cli-resume-class.test.ts`, "from an agent
 * shell"). `ethos missions show <id>` prints each paused class with this command.
 */
export async function runResumeClass(
  positionals: readonly string[],
  deps: { missions: Pick<MissionsRuntime, 'resumeClass'> },
  guard: (what: string) => void,
): Promise<MissionsOutput> {
  const [missionId, cls] = positionals;
  if (missionId === undefined || cls === undefined) {
    throw invalid(
      'resume-class needs a mission id and an action class',
      'ethos missions resume-class <id> <class>',
    );
  }
  guard('resuming a paused action class');
  const r = await deps.missions.resumeClass(missionId, cls, 'cli');
  if (r === null) throw busy();
  if (!r.ok) {
    if (r.code === 'mission_not_found') {
      throw notFound(
        `mission "${missionId}" does not exist`,
        'Check the id with "ethos missions list".',
      );
    }
    throw new EthosError({
      code: r.code === 'owner_required' ? 'FORBIDDEN' : 'INVALID_INPUT',
      cause: `${r.code}: ${r.code === 'not_paused' ? `"${cls}" is not paused` : 'only the owner can resume a class'}`,
      action: `Nothing was changed. See what is paused with "ethos missions show ${missionId}".`,
      details: { reason: r.code },
    });
  }
  return {
    lines: [`${missionId}: ${cls} resumed`],
    data: { mission: { id: missionId, resumed: cls } },
  };
}

/**
 * `ethos missions redo <id> <actionId>`: re-applies one undone `git_push` / `git_merge` as actor
 * `cli` (`MissionsRuntime.redoAction` -> `MissionActionLedger.redo`, the path `missions.redo` runs).
 * Refused from an agent shell through `guard` (`missions-cli-redo.test.ts`, "from an agent shell").
 */
async function runRedo(
  missionId: string,
  actionId: string | undefined,
  deps: UndoCommandDeps,
  guard: (what: string) => void,
): Promise<MissionsOutput> {
  if (actionId === undefined) {
    throw invalid(
      'redo needs a mission id and an action id',
      'ethos missions redo <id> <actionId>',
    );
  }
  guard('redoing an action');
  const { view } = await deps.missions.open();
  if (view.getMission(missionId) === null) {
    throw notFound(
      `mission "${missionId}" does not exist`,
      'Check the id with "ethos missions list".',
    );
  }
  if (!view.listActions(missionId).some((a) => a.id === actionId)) {
    throw notFound(
      `action "${actionId}" is not in mission "${missionId}"`,
      `See the actions with "ethos missions export ${missionId}".`,
    );
  }
  const r = await deps.missions.redoAction(actionId, 'cli');
  if (r === null) throw busy();
  if (!r.ok) return undoRefused(r.code, missionId, true);
  return {
    lines: [`${actionId}: redone (redo action ${r.action.id})`],
    data: { action: r.action },
  };
}

/** `undo`, `redo`, `promote` or `demote`; `positionals` are the arguments after the verb, flags removed. */
export async function runUndoVerb(
  verb: 'undo' | 'redo' | 'promote' | 'demote',
  positionals: readonly string[],
  deps: UndoCommandDeps,
  guard: (what: string) => void,
): Promise<MissionsOutput> {
  const [missionId, actionId] = positionals;
  if (missionId === undefined)
    throw invalid(`${verb} needs a mission id`, `ethos missions ${verb} <id>`);
  if (verb === 'redo') return runRedo(missionId, actionId, deps, guard);
  if (verb === 'undo') {
    if (actionId === undefined) {
      throw invalid(
        'undo needs a mission id and an action id',
        'ethos missions undo <id> <actionId>',
      );
    }
    guard('undoing an action');
    const { view } = await deps.missions.open();
    if (view.getMission(missionId) === null) {
      throw notFound(
        `mission "${missionId}" does not exist`,
        'Check the id with "ethos missions list".',
      );
    }
    if (!view.listActions(missionId).some((a) => a.id === actionId)) {
      throw notFound(
        `action "${actionId}" is not in mission "${missionId}"`,
        `See the actions with "ethos missions export ${missionId}".`,
      );
    }
    const r = await deps.missions.undoAction(actionId, 'cli');
    if (r === null) throw busy();
    if (!r.ok) return undoRefused(r.code, missionId);
    return {
      lines: [`${actionId}: undone (undo action ${r.action.id})`],
      data: { action: r.action },
    };
  }
  guard(verb === 'promote' ? 'raising a mission level' : 'lowering a mission level');
  const moved = await moveMissionLevel(
    { runtime: deps.missions, storage: deps.storage, dataDir: deps.dataDir },
    missionId,
    verb,
    'cli',
  );
  if (!moved.ok) {
    if (moved.code === 'mission_not_found') {
      throw notFound(moved.message, 'Check the id with "ethos missions list".');
    }
    if (moved.code === 'missions_busy') throw busy();
    throw new EthosError({
      code: moved.code === 'owner_required' ? 'FORBIDDEN' : 'INVALID_INPUT',
      cause: `${moved.code}: ${moved.message}`,
      action: 'Nothing was changed. Check the level with "ethos missions show <id>".',
      details: { reason: moved.code },
    });
  }
  return {
    lines: [`${missionId}: level ${moved.from} -> ${moved.to}`],
    data: { mission: { id: moved.id, level: moved.to, from: moved.from } },
  };
}
