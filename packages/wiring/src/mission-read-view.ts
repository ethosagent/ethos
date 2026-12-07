import type { MissionsReadView } from './compose-missions-types';

/** A read view with nothing in it: what `open()` returns while missions are off and no ledger exists. */
export const EMPTY_VIEW: MissionsReadView = {
  getMission: () => null,
  listMissions: () => [],
  getVersion: () => null,
  listVersions: () => [],
  listMilestones: () => [],
  listBacklog: () => [],
  listActions: () => [],
  listEvents: () => [],
  getEvent: () => null,
  hasEvent: () => false,
  lineage: () => [],
  listWakeups: () => [],
  listReservations: () => [],
  listReports: () => [],
};

/** The explicit read projection: every method delegated by name, so no writer can ride along. */
export function readView(view: MissionsReadView): MissionsReadView {
  return {
    getMission: (id) => view.getMission(id),
    listMissions: (f) => view.listMissions(f),
    getVersion: (m, v) => view.getVersion(m, v),
    listVersions: (m) => view.listVersions(m),
    listMilestones: (m, v) => view.listMilestones(m, v),
    listBacklog: (m, s) => view.listBacklog(m, s),
    listActions: (m) => view.listActions(m),
    listEvents: (m, o) => view.listEvents(m, o),
    getEvent: (id) => view.getEvent(id),
    hasEvent: (m, k, r) => view.hasEvent(m, k, r),
    lineage: (id) => view.lineage(id),
    listWakeups: (m, s) => view.listWakeups(m, s),
    listReservations: (m, d) => view.listReservations(m, d),
    listReports: (m, k) => view.listReports(m, k),
  };
}
