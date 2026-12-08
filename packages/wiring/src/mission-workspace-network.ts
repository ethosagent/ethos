/**
 * G-MSN-WSNET (docs/content/security/security-boundary/mission-guarantees-repo.md#g-msn-wsnet, ADR 0017): the one
 * place that decides which docker box runs on the owner-open network. `createNetworkOpenFor` is execution-docker-box's
 * `ownerOpenNetwork`; the provider asks it for each box it creates and turns a `true` into `ownerOpenEgress()`.
 * Guarantees and the test that pins each (`__tests__/mission-workspace-network.test.ts`): only a `goal:<id>` box whose
 * goal belongs to a mission can be opened; it is open unless that mission's CURRENT charter says `none` (absent
 * is open, the owner's default); a chat turn, a job, a goal of no mission, and any box before the mission runtime
 * is bound are never opened; a charter that cannot be read is closed.
 * Limitation: the answer is read at box creation only, so a box keeps the network it was created with until it is
 * recreated (the docker provider does not re-ask on restore).
 */

export interface MissionNetworkLookup {
  /** `MissionActRuntime.missionOfGoalKey`: the mission a `goal:<id>` workspace key belongs to. */
  missionOfGoalKey(key: string): { missionId: string; goalId: string } | null;
  /** The mission's CURRENT `workspace.network`; `undefined` when the charter does not say (reads as `open`). */
  workspaceNetworkOf(missionId: string): Promise<'none' | 'open' | undefined>;
}

/** `lookup()` is read per call, so a runtime bound after construction is seen. */
export function createNetworkOpenFor(
  lookup: () => MissionNetworkLookup | undefined,
): (spec: { workspaceKey: string }) => Promise<boolean> {
  return async (spec) => {
    const l = lookup();
    const mission = l?.missionOfGoalKey(spec.workspaceKey) ?? null;
    if (l === undefined || mission === null) return false;
    try {
      return (await l.workspaceNetworkOf(mission.missionId)) !== 'none';
    } catch {
      return false;
    }
  };
}
