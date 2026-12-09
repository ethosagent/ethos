import type { MissionAction } from '@ethosagent/types';
import type { MissionActionRow } from '@ethosagent/web-contracts';

/** The reads the Actions rows need: the intent event (its actor) and the goal's backlog item (its title). */
export interface ActionRowReads {
  getEvent(id: string): { actor: string } | null;
  /** The title of the mission's backlog item whose goal is `goalId`, or undefined. */
  goalTitles: ReadonlyMap<string, string>;
}

const REDOABLE = new Set(['git_push', 'git_merge']);

/** The recipe fields the Actions tab words a row with; anything unreadable is null. */
function recipeOf(a: MissionAction): {
  branch: string | null;
  sha: string | null;
  from: string | null;
} {
  let r: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(a.undoRecipeJson ?? 'null');
    if (parsed !== null && typeof parsed === 'object') r = parsed as Record<string, unknown>;
  } catch {
    r = {};
  }
  const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return {
    branch: s(r.branch),
    sha: a.actionClass === 'git_merge' ? s(r.to) : s(r.sha),
    from: a.actionClass === 'git_merge' ? s(r.from) : null,
  };
}

/**
 * One ledger row as `missions.get` sends it: the row itself, who recorded it, the goal's title and
 * the recipe's branch and commits, so the Actions tab can say what happened in plain words. `undoable`
 * and `redoable` are hints with the ledger's own tests (`MissionActionLedger.undo` / `.redo`): the
 * button is a hint, the ledger decides.
 */
export function actionRowOf(
  a: MissionAction,
  all: readonly MissionAction[],
  reads: ActionRowReads,
): MissionActionRow {
  const recipe = recipeOf(a);
  const redone = all.some(
    (b) =>
      b.parentActionId === a.id &&
      b.toolName === 'redo' &&
      (b.state === 'intent' || b.state === 'done' || b.state === 'unresolved'),
  );
  return {
    id: a.id,
    class: a.actionClass,
    target: a.target,
    state: a.state,
    parentActionId: a.parentActionId,
    undoable:
      a.state === 'done' && a.reversible && a.undoRecipeJson !== null && a.actionClass !== 'undo',
    createdAt: a.createdAt,
    toolName: a.toolName,
    actor: reads.getEvent(a.eventId)?.actor ?? null,
    goalTitle: a.goalId === null ? null : (reads.goalTitles.get(a.goalId) ?? null),
    branch: recipe.branch,
    sha: recipe.sha,
    fromSha: recipe.from,
    redoable: a.state === 'undone' && REDOABLE.has(a.actionClass) && !redone,
  };
}
