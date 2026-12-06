import type { MissionAuditStore, MissionStore, MissionStoreNoUpdate } from '@ethosagent/types';

/**
 * The mission store as every consumer gets it (runner, charter service, surfaces): a real object
 * with NO row-update method, `appendEvent`, `atomic` or `close` at run time, not just a narrower type.
 * A caller that reaches for one through a cast, a computed key or `Reflect` finds nothing
 * (`real-store.test.ts`, "the store view"; `private-deps.test.ts`). Each method is delegated
 * explicitly, so a new `MissionStore` method fails to compile here until it is listed (or omitted
 * from `MissionStoreNoUpdate`). Only the machine gets the real store, and only `MissionAudit` gets
 * `createMissionAuditView`.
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
    setBacklogState: (id, s, d) => store.setBacklogState(id, s, d),
    recordActionIntent: (i) => store.recordActionIntent(i),
    settleAction: (id, o) => store.settleAction(id, o),
    listActions: (m) => store.listActions(m),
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
    settleReport: (id, p) => store.settleReport(id, p),
    claimReport: (id, c) => store.claimReport(id, c),
  };
}

/**
 * What `MissionAudit` (the single event writer) gets: `appendEvent` and the reads it needs, and
 * nothing that writes a mission row or closes the store. Never hand it to anything but the audit
 * (`private-deps.test.ts`, "the audit view").
 */
export function createMissionAuditView(store: MissionStore): MissionAuditStore {
  return {
    getMission: (id) => store.getMission(id),
    appendEvent: (i) => store.appendEvent(i),
    getEvent: (id) => store.getEvent(id),
    listEvents: (m, o) => store.listEvents(m, o),
    lineage: (id) => store.lineage(id),
  };
}
