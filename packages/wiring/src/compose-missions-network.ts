import {
  type BoundMissionFetch,
  bindMissionFetch,
  type MissionActGuard,
  type MissionAudit,
} from '@ethosagent/mission-runner';
import type { safeFetch } from '@ethosagent/safety-network';
import type { Goal, MissionStoreNoUpdate } from '@ethosagent/types';
import { isMissionOrigin } from './mission-act-wiring';

// Plan D22 / Task 3.0: `missionFetch` bound per mission, for the callers wiring hands a fetch to.

export interface MissionNetworkDeps {
  /** The opened ledger's pieces, read on each fetch (never at bind time, so binding opens nothing). */
  built(): {
    view: Pick<MissionStoreNoUpdate, 'findBacklogByGoalId'>;
    audit: Pick<MissionAudit, 'append'>;
    guard: Pick<MissionActGuard, 'check'>;
  };
}

export interface MissionNetwork {
  /**
   * `missionFetch` bound to one mission. `fetch` is the watcher `fetchFn` of a mission `watch`
   * trigger; `safeFetch` is the fetch of its goals' `http` checks.
   */
  fetchFor(missionId: string): BoundMissionFetch;
  /** `GoalVerifierDeps.fetchFor`: `null` for a goal that is not a mission's (the plain `safeFetch` runs). */
  httpFetchFor(goal: Pick<Goal, 'id' | 'origin'>): typeof safeFetch | null;
}

/** Refuses every request: the fetch of a mission goal whose mission does not resolve. */
export const refuseMissionFetch =
  (reason: string): typeof safeFetch =>
  async (url) => ({ ok: false, reason, hop: 0, url });

/**
 * Binds `missionFetch` (extensions/mission-runner/src/act/network.ts) to a mission.
 *
 * - The exemption list is the charter's `grant.network.allow` as `MissionActGuard.check` returns
 *   it: only while the mission may act (enabled, active, unexpired, the file's SHA-256 equal to the
 *   row's). Any refusal of the guard makes the bound fetch refuse EVERY request
 *   (`mission_not_active`, `missionFetch`), public ones too: a paused, expired or disabled mission
 *   does not reach the network at all. A charter edited outside `MissionCharterService.save`
 *   therefore grants no port and fetches nothing (`MissionCharterService.load`).
 * - A goal whose origin is `mission:<id>` but whose backlog item is missing or names another
 *   mission gets a fetch that refuses everything (`mission_unresolved`); it never falls back to
 *   the plain `safeFetch`, where a check's `allowPrivateNetwork` would apply.
 * - No deployment allow or deny list is passed: there is no deployment-wide network policy today
 *   (the verifier's `http` checks also run with an empty one).
 * Pinned by `mission-network-wiring.test.ts`.
 * Limitation: the unresolved-goal refusal writes no mission event (there is no mission to file it under).
 */
export function createMissionNetwork(d: MissionNetworkDeps): MissionNetwork {
  // One binding per mission, kept so its audit coalescing window survives across calls (a check
  // fetches on every poll). Bound by the number of missions.
  const bound = new Map<string, BoundMissionFetch>();
  const fetchFor = (missionId: string): BoundMissionFetch => {
    const have = bound.get(missionId);
    if (have) return have;
    const made = bindMissionFetch({
      missionId,
      grant: async () => {
        const g = await d.built().guard.check(missionId);
        return g.ok
          ? { allow: g.charter.grant.network?.allow ?? [], grantVersion: g.mission.grantVersion }
          : null;
      },
      audit: { append: (e) => d.built().audit.append(e) },
    });
    bound.set(missionId, made);
    return made;
  };
  return {
    fetchFor,
    httpFetchFor: (goal) => {
      if (!isMissionOrigin(goal.origin)) return null;
      return async (url, opts) => {
        const item = d.built().view.findBacklogByGoalId(goal.id);
        if (item === null || goal.origin !== `mission:${item.missionId}`) {
          return refuseMissionFetch('mission_unresolved: no mission resolves for this goal')(
            url,
            opts,
          );
        }
        return fetchFor(item.missionId).safeFetch(url, opts);
      };
    },
  };
}
