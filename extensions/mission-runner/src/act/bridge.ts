import type { BacklogItem, Mission, MissionCharter, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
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
  store: Pick<MissionStore, 'listBacklog' | 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
  /** Estimated USD to build one item; wiring supplies it. */
  estimateUsd: (item: BacklogItem) => number;
  /** Held for the L1 path; the shadow path never calls it. */
  goals: MissionGoalPort;
}

const WouldPayload = z.object({ would: z.enum(['build', 'ship']), item_id: z.string() });

/**
 * Shadow mode (L0): for each adopted item, one `would_build` and one `would_ship` record, written
 * as `fyi` events (actor `system`, ref the backlog item in `missions`) because `would_*` is not a
 * `MissionEventKind`; the payload's `would` field tells them apart. Executes nothing: no goal, no
 * sandbox, no ledger row. Each item is written once: dedupe reads the mission's events
 * (`shadow.test.ts`, "writes each would_build once"). Limitation: the dedupe scan is linear in the
 * timeline, and an item that is edited after its record is not re-estimated.
 */
export class ShadowBridge {
  constructor(private readonly deps: ShadowBridgeDeps) {}

  /** Returns the ids of the items recorded by this call. */
  run(mission: Mission, charter: MissionCharter): string[] {
    const { store, audit } = this.deps;
    const events = store.listEvents(mission.id);
    const recorded = new Set<string>();
    for (const e of events) {
      if (e.kind !== 'fyi') continue;
      let raw: unknown;
      try {
        raw = JSON.parse(e.payloadJson);
      } catch {
        continue;
      }
      const p = WouldPayload.safeParse(raw);
      if (p.success && p.data.would === 'build') recorded.add(p.data.item_id);
    }
    const known = new Set(events.map((e) => e.id));
    const repos = (charter.grant.github?.repos ?? []).map(
      (r) => `${charter.grant.github?.org}/${r}`,
    );
    const out: string[] = [];
    for (const item of store.listBacklog(mission.id, 'adopted')) {
      if (recorded.has(item.id)) continue;
      const parentId =
        item.decisionEventId !== null && known.has(item.decisionEventId)
          ? item.decisionEventId
          : undefined;
      const base = {
        missionId: mission.id,
        kind: 'fyi' as const,
        actor: 'system' as const,
        refStore: 'missions' as const,
        refId: item.id,
        ...(parentId !== undefined ? { parentId } : {}),
      };
      const build = audit.append({
        ...base,
        payload: {
          would: 'build',
          shadow: true,
          item_id: item.id,
          title: item.title,
          estimated_usd: this.deps.estimateUsd(item),
        },
      });
      audit.append({
        ...base,
        parentId: build.id,
        payload: { would: 'ship', shadow: true, item_id: item.id, title: item.title, repos },
      });
      out.push(item.id);
    }
    return out;
  }
}
