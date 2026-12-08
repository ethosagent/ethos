/**
 * G-MSN-WSNET (docs/content/security/security-boundary/mission-guarantees-repo.md#g-msn-wsnet, ADR 0017): the one
 * place that decides which docker box runs on the owner-open network. `createNetworkOpenFor` is execution-docker-box's
 * `ownerOpenNetwork`; the provider asks it for each box it creates (and again on a restore) and turns a `true` into
 * `ownerOpenEgress()`. Guarantees and the test that pins each (`__tests__/mission-workspace-network.test.ts`): only a
 * `goal:<id>` box whose goal belongs to a mission can be opened; it is open unless that mission's CURRENT charter says
 * `none` (absent is open, the owner's default) or an explicit restriction applies (the operator egress ceiling
 * `execution.sandbox.egress.allow` without `*`, or the mission personality's `safety.network.allow: []`: explicit
 * restrictions win over the default); a chat turn, a job, a goal of no mission, and any box before the mission
 * runtime is bound are never opened; a charter, a goal-key lookup or a restriction lookup that throws is closed.
 * `missionNetworkOpen` is the one function behind both the box and the deploy's `boxEgressBlockedOf`.
 * Limitation: the answer is read at box creation and again at restore; a RUNNING box keeps its network until it stops.
 */

import type { NetworkRestriction } from '@ethosagent/mission-runner';
import type { PersonalityConfig } from '@ethosagent/types';

export type { NetworkRestriction };

export interface MissionNetworkLookup {
  /** `MissionActRuntime.missionOfGoalKey`: the mission a `goal:<id>` workspace key belongs to. */
  missionOfGoalKey(key: string): { missionId: string; goalId: string } | null;
  /** The mission's CURRENT `workspace.network`; `undefined` when the charter does not say (reads as `open`). */
  workspaceNetworkOf(missionId: string): Promise<'none' | 'open' | undefined>;
  /** What restricts the mission's network beyond the charter (`missionNetworkRestrictionOf`); `undefined` for nothing. */
  networkRestrictionOf(missionId: string): Promise<NetworkRestriction | undefined>;
}

type NetworkPolicy = NonNullable<PersonalityConfig['safety']>['network'];

/**
 * The explicit restriction that closes the box whatever the charter says: the operator ceiling when it is
 * configured and has no `*`, else the personality's `safety.network.allow` when it is an explicit empty array.
 * An absent policy or ceiling restricts nothing (the owner-open default stands).
 */
export function networkRestrictionOf(d: {
  ceiling?: readonly string[] | undefined;
  policy?: NetworkPolicy | undefined;
}): NetworkRestriction | undefined {
  if (d.ceiling !== undefined && !d.ceiling.includes('*')) return 'ceiling';
  if (d.policy?.allow !== undefined && d.policy.allow.length === 0) return 'personality';
  return undefined;
}

/** `networkRestrictionOf` for one mission: its personality's policy and the operator ceiling. */
export function missionNetworkRestrictionOf(d: {
  personalityIdOf(missionId: string): Promise<string | undefined>;
  personalities: { get(id: string): PersonalityConfig | undefined };
  ceiling?: readonly string[] | undefined;
}): (missionId: string) => Promise<NetworkRestriction | undefined> {
  return async (missionId) => {
    const id = await d.personalityIdOf(missionId);
    const personality = id === undefined ? undefined : d.personalities.get(id);
    return networkRestrictionOf({ ceiling: d.ceiling, policy: personality?.safety?.network });
  };
}

/**
 * Whether the mission's box is on the owner-open network: the charter does not say `none` and nothing restricts
 * it. Throws when either lookup throws; callers fail closed.
 */
export async function missionNetworkOpen(
  l: Pick<MissionNetworkLookup, 'workspaceNetworkOf' | 'networkRestrictionOf'>,
  missionId: string,
): Promise<boolean> {
  if ((await l.workspaceNetworkOf(missionId)) === 'none') return false;
  return (await l.networkRestrictionOf(missionId)) === undefined;
}

/** `lookup()` is read per call, so a runtime bound after construction is seen. */
export function createNetworkOpenFor(
  lookup: () => MissionNetworkLookup | undefined,
): (spec: { workspaceKey: string }) => Promise<boolean> {
  return async (spec) => {
    const l = lookup();
    if (l === undefined) return false;
    try {
      const mission = l.missionOfGoalKey(spec.workspaceKey);
      return mission !== null && (await missionNetworkOpen(l, mission.missionId));
    } catch {
      return false;
    }
  };
}
