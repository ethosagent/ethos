import type { MissionStore, MissionStoreNoUpdate } from '@ethosagent/types';

/**
 * The mission store as every consumer except `MissionStateMachine` gets it: a real object that has
 * NO row-update method at run time, not just a narrower type. A caller that reaches for it through a
 * cast, a computed key or `Reflect` finds nothing (`single-owner.test.ts`, "the view has no row
 * update"). Each method is delegated explicitly, so a new `MissionStore` method fails to compile
 * here until it is listed. Hand the runner, the charter service and the audit this view; only the
 * machine gets the real store.
 */
export function createMissionStoreView(store: MissionStore): MissionStoreNoUpdate {
  return {
    insertMission: (i) => store.insertMission(i),
    getMission: (id) => store.getMission(id),
    listMissions: (f) => store.listMissions(f),
    insertVersion: (i) => store.insertVersion(i),
    getVersion: (m, v) => store.getVersion(m, v),
    listVersions: (m) => store.listVersions(m),
    lockVersionSpec: (m, v, spec) => store.lockVersionSpec(m, v, spec),
    setVersionState: (m, v, s) => store.setVersionState(m, v, s),
    insertMilestone: (i) => store.insertMilestone(i),
    listMilestones: (m, v) => store.listMilestones(m, v),
    setMilestoneState: (id, s) => store.setMilestoneState(id, s),
    insertBacklogItem: (i) => store.insertBacklogItem(i),
    listBacklog: (m, s) => store.listBacklog(m, s),
    setBacklogState: (id, s) => store.setBacklogState(id, s),
    recordActionIntent: (i) => store.recordActionIntent(i),
    settleAction: (id, o) => store.settleAction(id, o),
    listActions: (m) => store.listActions(m),
    appendEvent: (i) => store.appendEvent(i),
    listEvents: (m, o) => store.listEvents(m, o),
    getEvent: (id) => store.getEvent(id),
    hasEvent: (m, k, r) => store.hasEvent(m, k, r),
    lineage: (id) => store.lineage(id),
    insertWakeup: (i) => store.insertWakeup(i),
    listWakeups: (m, s) => store.listWakeups(m, s),
    insertReservation: (i) => store.insertReservation(i),
    listReservations: (m, d) => store.listReservations(m, d),
    insertReport: (i) => store.insertReport(i),
    listReports: (m, k) => store.listReports(m, k),
    close: () => store.close(),
  };
}
