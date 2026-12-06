import { randomUUID } from 'node:crypto';
import type { BacklogItem, MissionStore } from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';

/** An idea Think found for the mission: a usage signal, a new issue, a competitor change. */
export interface DiscoveredIdea {
  /** Stable id of the source (finding id, issue url); the dedupe key. */
  sourceRef: string;
  title: string;
  bodyMd: string;
}

/** Where ideas come from. Wired in `composeMissions` from the linked initiatives' findings. */
export interface MissionIdeaPort {
  ideasForMission(missionId: string): DiscoveredIdea[];
}

export interface FeatureDiscoveryDeps {
  ideas: MissionIdeaPort;
  store: Pick<MissionStore, 'listBacklog' | 'insertBacklogItem'>;
  audit: Pick<MissionAudit, 'append'>;
  newId?: () => string;
}

/**
 * Adds each new idea to the backlog as a `proposed` `discovery` item and records a `backlog_item`
 * event. An idea whose `sourceRef` is already a discovery item of the mission is skipped
 * (`feature-discovery.test.ts`). It adopts nothing: adoption stays with the owner decision path.
 * Limitation until Task 4.5: no expected effect, check or usage signal; ideas arrive from the port as given.
 */
export function featureDiscovery(missionId: string, deps: FeatureDiscoveryDeps): BacklogItem[] {
  const newId = deps.newId ?? randomUUID;
  const existing = deps.store.listBacklog(missionId);
  const known = new Set(
    existing.filter((i) => i.sourceKind === 'discovery').map((i) => i.sourceRef),
  );
  let rank = existing.reduce((max, i) => Math.max(max, i.rank), 0);
  const added: BacklogItem[] = [];
  for (const idea of deps.ideas.ideasForMission(missionId)) {
    if (known.has(idea.sourceRef)) continue;
    known.add(idea.sourceRef);
    const item = deps.store.insertBacklogItem({
      id: newId(),
      missionId,
      sourceKind: 'discovery',
      sourceRef: idea.sourceRef,
      title: idea.title,
      bodyMd: idea.bodyMd,
      kind: 'other',
      rank: ++rank,
    });
    deps.audit.append({
      missionId,
      kind: 'backlog_item',
      actor: 'mission:auto',
      payload: { backlogItemId: item.id, sourceKind: 'discovery', sourceRef: idea.sourceRef },
    });
    added.push(item);
  }
  return added;
}
