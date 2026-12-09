import { parseLocalRecipe } from './deploy-local';

/** The slice of a ledger row the deploy tools read (a `MissionAction` satisfies it). */
export interface DeployActionRow {
  id: string;
  missionId: string;
  actionClass: string;
  target: string;
  state: string;
  parentActionId: string | null;
  undoRecipeJson: string | null;
}

/** Ids of the rows that a done `rollback` or `undo` has reversed. */
function reversedIds(rows: readonly DeployActionRow[]): Set<string | null> {
  return new Set(
    rows
      .filter(
        (a) =>
          a.parentActionId !== null &&
          a.state === 'done' &&
          (a.actionClass === 'rollback' || a.actionClass === 'undo'),
      )
      .map((a) => a.parentActionId),
  );
}

/** The done deploys of `target` that nothing has reversed, oldest first. */
function liveDeploys(rows: readonly DeployActionRow[], target: string): DeployActionRow[] {
  const reversed = reversedIds(rows);
  return rows.filter(
    (a) =>
      a.actionClass === 'deploy' &&
      a.target === target &&
      a.state === 'done' &&
      !reversed.has(a.id),
  );
}

/**
 * Why the deploy row `deployId` may not be rolled back or undone now, or `null` when it may:
 * `already_rolled_back` (it has a done `rollback` or `undo` child) or `not_latest_deploy` (a newer
 * done deploy of the same target has not been reversed, so restoring this one's previous images
 * would replace that newer deploy).
 */
export function staleDeploy(
  rows: readonly DeployActionRow[],
  deployId: string,
  target: string,
): 'already_rolled_back' | 'not_latest_deploy' | null {
  if (reversedIds(rows).has(deployId)) return 'already_rolled_back';
  return liveDeploys(rows, target).at(-1)?.id === deployId ? null : 'not_latest_deploy';
}

/**
 * The checked config JSON the newest live deploy of `target` recorded, or `null` when there is none
 * on record: it is what the containers now running were made from, so the next deploy keeps it as
 * `previousConfig` to restore from.
 */
export function liveDeployConfig(rows: readonly DeployActionRow[], target: string): string | null {
  const last = liveDeploys(rows, target).at(-1);
  if (last?.undoRecipeJson == null) return null;
  try {
    const config = parseLocalRecipe(JSON.parse(last.undoRecipeJson))?.config ?? '';
    return config === '' ? null : config;
  } catch {
    return null;
  }
}
