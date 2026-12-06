import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { CharterEditor } from '../components/missions/CharterEditor';
import { LoadingState } from '../components/ui/LoadingState';
import { useMissionControl } from '../features/missions/api/mutations';
import {
  useMissionDetail,
  useMissionsSettings,
  useMissionTimeline,
} from '../features/missions/api/queries';
import { draftFromCharter } from '../features/missions/charter-form';
import { ACTIVATE_RELOAD_TEXT, isConflictError } from '../features/missions/conflict';

type Tab = 'ideas' | 'timeline' | 'charter';
const TABS: ReadonlyArray<{ key: Tab; label: string }> = [
  { key: 'ideas', label: 'Ideas' },
  { key: 'timeline', label: 'Timeline' },
  { key: 'charter', label: 'Charter' },
];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}

/** Saves what this page shows as one JSON file: the web counterpart of `ethos missions export`. */
function downloadJson(name: string, doc: unknown): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

// One mission: its state and controls, the "Runs on" line, and tabs for ideas, the timeline and the
// charter. Counterpart of `ethos missions show | pause | resume | stop | trace | export`.
export function MissionDetail() {
  const { id = '' } = useParams<{ id: string }>();
  const detail = useMissionDetail(id);
  const timeline = useMissionTimeline(id);
  const settings = useMissionsSettings();
  const control = useMissionControl();
  const [tab, setTab] = useState<Tab>('ideas');

  if (detail.isLoading) return <LoadingState label="Loading mission…" />;
  if (detail.error || !detail.data) {
    return (
      <div role="alert" className="mission-error">
        {detail.error instanceof Error ? detail.error.message : 'Could not load this mission.'}
      </div>
    );
  }
  const { mission, runsOn, ideas, charter, charterYaml, charterSha256, charterFileSha256 } =
    detail.data;
  const failure =
    control.activate.error ?? control.pause.error ?? control.resume.error ?? control.stop.error;
  const events = timeline.data?.events ?? [];

  return (
    <div className="mission-detail" data-mission-verb="show" data-testid="mission-detail">
      <h2 className="mission-title">{mission.title}</h2>
      <div className="mission-head">
        <span className={`mission-state mission-state-${mission.state}`}>{mission.state}</span>
        <span>{mission.personalityId}</span>
        <span>
          {mission.levelLabel}. {mission.levelMeans}
        </span>
        <span>{mission.modeLabel}</span>
      </div>
      {mission.pausedReason || mission.pausedReasonCode ? (
        <div className="mission-muted" data-mission-paused-code={mission.pausedReasonCode ?? ''}>
          Paused: {mission.pausedReason ?? mission.pausedReasonCode}
          {mission.pausedReason && mission.pausedReasonCode ? (
            <span className="mission-mono"> ({mission.pausedReasonCode})</span>
          ) : null}
        </div>
      ) : null}
      {mission.stopReason ? (
        <div className="mission-muted">Stopped: {mission.stopReason}</div>
      ) : null}
      <div className="mission-runs-on" data-mission-runs-on>
        Runs on: {runsOn.line}
      </div>
      {failure ? (
        <div role="alert" className="mission-error">
          {control.activate.error === failure && isConflictError(failure)
            ? ACTIVATE_RELOAD_TEXT
            : errorText(failure)}
        </div>
      ) : null}
      <div className="mission-actions">
        {mission.state === 'draft' ? (
          <button
            type="button"
            className="mission-primary"
            data-mission-verb="activate"
            disabled={control.activate.isPending}
            onClick={() => control.activate.mutate({ id, expectedCharterSha256: charterSha256 })}
          >
            Activate
          </button>
        ) : null}
        {mission.state === 'active' ? (
          <button
            type="button"
            data-mission-verb="pause"
            disabled={control.pause.isPending}
            onClick={() => control.pause.mutate({ id })}
          >
            Pause
          </button>
        ) : null}
        {mission.state === 'paused' ? (
          <button
            type="button"
            data-mission-verb="resume"
            disabled={control.resume.isPending}
            onClick={() => control.resume.mutate({ id })}
          >
            Resume
          </button>
        ) : null}
        {mission.state === 'active' || mission.state === 'paused' ? (
          <button
            type="button"
            data-mission-verb="stop"
            disabled={control.stop.isPending}
            onClick={() => control.stop.mutate({ id })}
          >
            Stop
          </button>
        ) : null}
        <button
          type="button"
          data-mission-verb="export"
          onClick={() =>
            downloadJson(`${mission.id}.json`, { mission, charterYaml, ideas, events })
          }
        >
          Export
        </button>
      </div>
      <div className="missions-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            data-mission-tab={t.key}
            {...(t.key === 'timeline' ? { 'data-mission-verb': 'trace' } : {})}
            aria-pressed={tab === t.key}
            className={`missions-tab${tab === t.key ? ' missions-tab-on' : ''}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'ideas' ? (
        <div className="mission-rows" data-mission-panel="ideas">
          {ideas.length === 0 ? <div className="mission-muted">No ideas yet.</div> : null}
          {ideas.map((i) => (
            <div key={i.id} className="mission-row" data-idea-id={i.id}>
              <span className="mission-row-title">{i.title}</span>
              <span className="mission-muted">
                {i.state} · {i.sourceKind} · {i.kind}
              </span>
              {i.bodyMd ? <span className="mission-muted">{i.bodyMd}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      {tab === 'timeline' ? (
        <div className="mission-rows" data-mission-panel="timeline">
          {events.length === 0 ? <div className="mission-muted">No events yet.</div> : null}
          {events.map((e) => (
            <div key={e.id} className="mission-row" data-event-id={e.id}>
              <span className="mission-row-title">{e.kind}</span>
              <span className="mission-muted">
                {e.at} · {e.actor}
                {e.parentId ? ` · follows ${e.parentId}` : ''}
              </span>
              <span className="mission-mono mission-muted">{e.payloadJson}</span>
            </div>
          ))}
        </div>
      ) : null}
      {tab === 'charter' ? (
        <CharterEditor
          key={`${mission.updatedAt}:${charterFileSha256 ?? ''}`}
          initial={draftFromCharter(charter)}
          expectedFileSha256={charterFileSha256}
          choices={{ levels: settings.data?.levels ?? [], modes: settings.data?.modes ?? [] }}
          lockedId={mission.id}
        />
      ) : null}
    </div>
  );
}
