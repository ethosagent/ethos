import type { MissionReportKind, MissionStore } from '@ethosagent/types';

/** What the inbox needs of the store: two reads. `MissionsReadView` (wiring) satisfies it. */
export type LocalInboxView = Pick<MissionStore, 'listMissions' | 'listReports'>;

export interface LocalReport {
  id: string;
  missionId: string;
  missionTitle: string;
  kind: MissionReportKind;
  bodyMd: string;
  sentAt: string;
}

export interface ListLocalReportsInput {
  personalityId: string;
  /** ISO time: only reports sent strictly after it. */
  since?: string;
  /** Default 20, at most 50. */
  limit?: number;
}

export const LOCAL_INBOX_DEFAULT_LIMIT = 20;
export const LOCAL_INBOX_MAX_LIMIT = 50;

/**
 * The reports a personality left for the owner on the `local` channel, newest first: rows that are
 * `sent`, carry `delivery_ref = 'local'`, a body and a `sent_at`. Owed, failed, skipped_empty and
 * external rows never appear.
 *
 * Guarantee: this is the only reader of local reports, and they are written only by
 * `MissionReporter` (`tell/reporter.ts`, `#deliver`, the `local` branch); a local report never
 * enters a session or a prompt. Pinned by `__tests__/mission-local-inbox.test.ts` (what is listed)
 * and `packages/wiring/src/__tests__/mission-report-no-session-write.test.ts` (no session rows).
 */
export function listLocalReports(
  view: LocalInboxView,
  input: ListLocalReportsInput,
): LocalReport[] {
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? LOCAL_INBOX_DEFAULT_LIMIT), 1),
    LOCAL_INBOX_MAX_LIMIT,
  );
  const out: LocalReport[] = [];
  for (const m of view.listMissions({ personalityId: input.personalityId })) {
    for (const r of view.listReports(m.id)) {
      if (r.state !== 'sent' || r.deliveryRef !== 'local' || !r.bodyMd || !r.sentAt) continue;
      if (input.since !== undefined && !(r.sentAt > input.since)) continue;
      out.push({
        id: r.id,
        missionId: m.id,
        missionTitle: m.title,
        kind: r.kind,
        bodyMd: r.bodyMd,
        sentAt: r.sentAt,
      });
    }
  }
  out.sort((a, b) =>
    a.sentAt === b.sentAt ? (a.id < b.id ? 1 : -1) : a.sentAt < b.sentAt ? 1 : -1,
  );
  return out.slice(0, limit);
}
