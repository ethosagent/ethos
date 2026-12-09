import type { BacklogItem, Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import { sha256 } from '../sha256';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import { oneLine } from '../think/model-text';
import { isVersionVerifyItem } from '../think/version-plan';
import { MAX_SPLIT, SPLIT_BODY_MAX, type StoredDiagnosis } from './diagnose';

const TITLE_MAX = 120;

export interface SplitItemDeps {
  store: Pick<MissionStoreNoUpdate, 'listBacklog' | 'insertBacklogItem' | 'hasEvent'>;
  audit: Pick<MissionAudit, 'append'>;
  machine: Pick<MissionStateMachine, 'splitByMission'>;
}

/** The deterministic id of part `n` (1-based) of `itemId`'s split after goal `goalId`: a second host derives the same row. */
export const splitPartId = (itemId: string, goalId: string, n: number): string =>
  `split-${sha256(`${itemId}\n${goalId}`).slice(0, 12)}-${n}`;

/**
 * Carries out a `split` diagnosis (plan D2): the failed `item` is replaced by its diagnosis's parts (at most
 * `MAX_SPLIT`), inserted as `proposed` plan items of the same version, ranked IN ITS PLACE (between its rank and
 * the next item's, so before the version's verify item), each with a `backlog_item` event `{ role: 'item_split',
 * from: <item>, goal_id }`; the plan adoption adopts them like any plan item. Then `splitByMission` moves the
 * original `failed` to `rejected` with a `decision` (tool `item_split`, actor `mission:auto`, `via` `mission_yolo`
 * under YOLO) so it no longer blocks the version (`skippedByMission`). A version's verify item is NEVER split
 * (`isVersionVerifyItem`): false, nothing written. Idempotent per goal (`splitPartId`). True when split.
 * Pinned by `split-item.test.ts`.
 */
export function splitItem(
  deps: SplitItemDeps,
  mission: Pick<Mission, 'id'>,
  item: BacklogItem,
  d: Pick<StoredDiagnosis, 'goal_id' | 'summary' | 'split'>,
  yolo: boolean,
): boolean {
  const parts = (d.split ?? []).slice(0, MAX_SPLIT);
  const versionId = item.versionId;
  if (parts.length === 0 || isVersionVerifyItem(item) || item.state !== 'failed') return false;
  // The parts are plan items of the item's version (what the plan adoption adopts): no version, no split.
  if (versionId === null) return false;
  const { store, audit } = deps;
  const backlog = store.listBacklog(mission.id);
  const next = backlog
    .filter((i) => i.versionId === versionId && i.id !== item.id && i.rank > item.rank)
    .reduce((min, i) => Math.min(min, i.rank), item.rank + 1);
  const step = (next - item.rank) / (parts.length + 1);
  const ids = parts.map((p, j) => {
    const id = splitPartId(item.id, d.goal_id, j + 1);
    if (!backlog.some((i) => i.id === id)) {
      store.insertBacklogItem({
        id,
        missionId: mission.id,
        versionId,
        ...(item.milestoneId !== null ? { milestoneId: item.milestoneId } : {}),
        sourceKind: 'plan',
        sourceRef: versionId,
        title: oneLine(`${oneLine(item.title, 50)}, ${p.title}`, TITLE_MAX),
        bodyMd: oneLine(`${p.body} (Split from "${item.title}".)`, SPLIT_BODY_MAX),
        kind: item.kind,
        rank: item.rank + step * (j + 1),
      });
    }
    if (!store.hasEvent(mission.id, 'backlog_item', id)) {
      audit.append({
        missionId: mission.id,
        kind: 'backlog_item',
        actor: 'system',
        refStore: 'missions',
        refId: id,
        payload: {
          backlogItemId: id,
          sourceKind: 'plan',
          sourceRef: versionId,
          role: 'item_split',
          from: item.id,
          goal_id: d.goal_id,
          version_id: versionId,
        },
      });
    }
    return id;
  });
  deps.machine.splitByMission(mission.id, item.id, `split: ${d.summary}`, { parts: ids, yolo });
  return true;
}
