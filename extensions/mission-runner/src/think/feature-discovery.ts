import { randomUUID } from 'node:crypto';
import type { BacklogItem, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import type { MissionAudit } from '../tell/audit';

const ItemPayload = z.object({ backlogItemId: z.string() });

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
  /** Read to find items whose `backlog_item` event is missing (a crash between the two writes). */
  events: Pick<MissionStore, 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
  newId?: () => string;
}

/**
 * Adds each new idea to the backlog as a `proposed` `discovery` item and records a `backlog_item`
 * event. An idea whose `sourceRef` is already a discovery item of the mission is skipped
 * (`feature-discovery.test.ts`). It adopts nothing: adoption stays with the owner decision path.
 * Heals a crash: when an item exists but no `backlog_item` event names it, the event is emitted on
 * the next run (`feature-discovery.test.ts`, "heals a missing event"); the event is matched by
 * `payload.backlogItemId`, an id generated here.
 * Limitations: no expected effect, check or usage signal until Task 4.5; the rank is read then
 * written without a lock, so two processes running discovery at once can assign the same rank.
 */
export function featureDiscovery(missionId: string, deps: FeatureDiscoveryDeps): BacklogItem[] {
  const newId = deps.newId ?? randomUUID;
  const existing = deps.store.listBacklog(missionId);
  const known = new Set(
    existing.filter((i) => i.sourceKind === 'discovery').map((i) => i.sourceRef),
  );
  const announced = new Set<string>();
  for (const e of deps.events.listEvents(missionId)) {
    if (e.kind !== 'backlog_item') continue;
    let raw: unknown;
    try {
      raw = JSON.parse(e.payloadJson);
    } catch {
      continue;
    }
    const parsed = ItemPayload.safeParse(raw);
    if (parsed.success) announced.add(parsed.data.backlogItemId);
  }
  const announce = (item: BacklogItem, sourceRef: string | null) =>
    deps.audit.append({
      missionId,
      kind: 'backlog_item',
      actor: 'system',
      payload: { backlogItemId: item.id, sourceKind: 'discovery', sourceRef },
    });
  for (const item of existing) {
    if (item.sourceKind === 'discovery' && !announced.has(item.id)) announce(item, item.sourceRef);
  }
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
    announce(item, idea.sourceRef);
    added.push(item);
  }
  return added;
}
