import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMissionReports } from '../../features/missions/api/queries';
import {
  browserStorage,
  readSeen,
  type SeenStorage,
  unseenReports,
  writeSeen,
} from '../../features/missions/report-seen';
import { PersonalityMark } from '../ui/PersonalityMark';

// Reports a personality left for the owner on the `local` channel (plan missions D19), shown under
// the conversation. Rows, not messages: they are read from `missions.reports` and never enter the
// chat reducer, the session store or a prompt (`__tests__/mission-report-rows.test.ts`;
// the server side is `packages/wiring/src/__tests__/mission-report-no-session-write.test.ts`).
// Dismiss moves a per-personality cursor in localStorage (`features/missions/report-seen.ts`).

export interface MissionReportRowsProps {
  personalityId: string;
  /** Test seam: the cursor store. Default: the browser's localStorage. */
  storage?: SeenStorage | null;
  /** Test seam: the clock for the 24-hour window. */
  now?: () => Date;
}

export function MissionReportRows({
  personalityId,
  storage = browserStorage(),
  now = () => new Date(),
}: MissionReportRowsProps) {
  const reports = useMissionReports(personalityId);
  const [seen, setSeen] = useState<string | null>(() => readSeen(storage, personalityId));
  const rows = unseenReports(reports.data?.reports ?? [], seen, now());
  if (rows.length === 0) return null;
  return (
    <div className="mission-report-rows" data-mission-reports={personalityId}>
      {rows.map((r) => (
        <div key={r.id} className="mission-report-row" data-mission-report={r.id}>
          <div className="mission-report-head">
            <PersonalityMark personalityId={personalityId} size={16} />
            <span className="mission-report-title">Report · {r.missionTitle}</span>
            <span className="mission-muted">{r.sentAt}</span>
          </div>
          <div className="mission-report-body">{r.bodyMd}</div>
          <div className="mission-report-actions">
            <Link to={`/p/${personalityId}/missions/${r.missionId}`}>Open mission</Link>
            <button
              type="button"
              data-mission-report-dismiss={r.id}
              onClick={() => setSeen(writeSeen(storage, personalityId, r.sentAt))}
            >
              Dismiss
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
