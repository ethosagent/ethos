import type { BacklogItem, Mission, MissionCharter, MissionStore } from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';

/**
 * Write side of the Act link: turns an adopted item into a goal. Satisfied by the goal runner's
 * create, bound in `composeMissions`; mission-runner never imports goal-runner. Declared now so the
 * L1 path (Task 2.x) lands on a fixed seam. Nothing in this file calls it: the shadow path executes
 * nothing (`shadow.test.ts`, "L0 never calls MissionGoalPort.create").
 */
export interface MissionGoalPort {
  create(input: {
    missionId: string;
    backlogItemId: string;
    title: string;
    bodyMd: string;
    origin: string;
  }): Promise<{ id: string }>;
}

export interface ShadowBridgeDeps {
  store: Pick<MissionStore, 'listBacklog' | 'hasEvent' | 'getEvent'>;
  audit: Pick<MissionAudit, 'append'>;
  /** Estimated USD to build one item; wiring supplies it. */
  estimateUsd: (item: BacklogItem) => number;
}

/**
 * Shadow mode (L0): for each adopted item, one `would_build` and one `would_ship` event (actor
 * `system`, `refId` the backlog item id, `refStore` `missions` because `mission_events.ref_store`
 * has no backlog store). Executes nothing: no goal, no sandbox, no ledger row.
 * Dedupe is on `kind` + `refId` through `MissionStore.hasEvent` (indexed), never on payload or a
 * timeline scan, and build and ship are checked separately: a crash between them is repaired by
 * writing the missing ship on the next tick (`shadow-review-fixes.test.ts`, "a crash between ...";
 * "a 70 KB title ..."; "an item id shaped like a secret ..."). In that repair the ship links to the
 * item's decision event, since the port has no lookup of the build event's id.
 * Limitation: an item edited after its record is not re-estimated.
 */
export class ShadowBridge {
  readonly #deps: ShadowBridgeDeps;

  constructor(deps: ShadowBridgeDeps) {
    this.#deps = deps;
  }

  /** Returns the ids of the items this call wrote at least one event for. */
  run(mission: Mission, charter: MissionCharter): string[] {
    const { store, audit } = this.#deps;
    const repos = (charter.grant.github?.repos ?? []).map(
      (r) => `${charter.grant.github?.org}/${r}`,
    );
    const out: string[] = [];
    for (const item of store.listBacklog(mission.id, 'adopted')) {
      const hasBuild = store.hasEvent(mission.id, 'would_build', item.id);
      const hasShip = store.hasEvent(mission.id, 'would_ship', item.id);
      if (hasBuild && hasShip) continue;
      const decision = item.decisionEventId === null ? null : store.getEvent(item.decisionEventId);
      const decisionId = decision?.missionId === mission.id ? decision.id : undefined;
      const base = {
        missionId: mission.id,
        actor: 'system' as const,
        refStore: 'missions' as const,
        refId: item.id,
      };
      let parentId = decisionId;
      if (!hasBuild) {
        parentId = audit.append({
          ...base,
          kind: 'would_build',
          ...(decisionId !== undefined ? { parentId: decisionId } : {}),
          payload: {
            shadow: true,
            item_id: item.id,
            title: item.title,
            estimated_usd: this.#deps.estimateUsd(item),
          },
        }).id;
      }
      if (!hasShip) {
        audit.append({
          ...base,
          kind: 'would_ship',
          ...(parentId !== undefined ? { parentId } : {}),
          payload: { shadow: true, item_id: item.id, title: item.title, repos },
        });
      }
      out.push(item.id);
    }
    return out;
  }
}
