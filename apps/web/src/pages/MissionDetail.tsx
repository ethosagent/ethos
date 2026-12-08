import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ActionsPanel } from '../components/missions/ActionsPanel';
import { CharterEditor } from '../components/missions/CharterEditor';
import { MissionFeed } from '../components/missions/MissionFeed';
import { NowLine } from '../components/missions/NowLine';
import { QuestionsPanel } from '../components/missions/QuestionsPanel';
import { StopConfirm } from '../components/missions/StopConfirm';
import { WakesPanel } from '../components/missions/WakesPanel';
import { WorkRows } from '../components/missions/WorkRows';
import { LoadingState } from '../components/ui/LoadingState';
import { PersonalityMark } from '../components/ui/PersonalityMark';
import {
  useAnswerQuestion,
  useIdeaDecide,
  useMissionControl,
  useMoveLevel,
  useRedoAction,
  useResumeClass,
  useUndoAction,
} from '../features/missions/api/mutations';
import {
  useMissionDetail,
  useMissionQuestions,
  useMissionsSettings,
  useMissionTimeline,
} from '../features/missions/api/queries';
import { useMissionLive } from '../features/missions/api/useMissionLive';
import { draftFromCharter } from '../features/missions/charter-form';
import { ACTIVATE_RELOAD_TEXT, missionErrorText } from '../features/missions/conflict';
import { eventSentence } from '../features/missions/event-sentence';
import { primaryAction, primaryVerbAttr } from '../features/missions/primary-action';

type Tab = 'ideas' | 'reports' | 'actions' | 'timeline' | 'charter';
const TABS: ReadonlyArray<{ key: Tab; label: string }> = [
  { key: 'ideas', label: 'Ideas' },
  { key: 'reports', label: 'Reports' },
  { key: 'actions', label: 'Actions' },
  { key: 'timeline', label: 'Timeline' },
  { key: 'charter', label: 'Charter' },
];

/** `?tab=actions` opens that tab (a link from a chat card or a report lands there). */
function tabOf(raw: string | null): Tab {
  return TABS.find((t) => t.key === raw)?.key ?? 'ideas';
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
  const live = useMissionLive(id);
  const settings = useMissionsSettings();
  const control = useMissionControl();
  const decide = useIdeaDecide();
  const questions = useMissionQuestions(id);
  const answer = useAnswerQuestion();
  const undo = useUndoAction();
  const redo = useRedoAction();
  const level = useMoveLevel();
  const resumeClass = useResumeClass();
  const [params] = useSearchParams();
  const [tab, setTab] = useState<Tab>(tabOf(params.get('tab')));
  const [confirmingStop, setConfirmingStop] = useState(false);

  if (detail.isLoading) return <LoadingState label="Loading mission…" />;
  if (detail.error || !detail.data) {
    return (
      <div role="alert" className="mission-error">
        {detail.error instanceof Error ? detail.error.message : 'Could not load this mission.'}
      </div>
    );
  }
  const {
    mission,
    runsOn,
    ideas,
    reports,
    actions,
    charterLevel,
    charter,
    charterYaml,
    charterSha256,
    charterFileSha256,
  } = detail.data;
  const failure =
    control.activate.error ??
    control.pause.error ??
    control.resume.error ??
    control.stop.error ??
    level.promote.error ??
    level.demote.error ??
    resumeClass.error ??
    decide.error;
  const moveable =
    mission.state === 'draft' || mission.state === 'active' || mission.state === 'paused';
  // Demote while the row is above 0. Promote only back up to the charter's own level: more than that
  // is a charter edit (the Charter tab), and the server refuses it the same way.
  const canDemote = moveable && mission.level > 0;
  const canPromote = moveable && charterLevel !== null && mission.level < charterLevel;
  const events = timeline.data?.events ?? [];
  const name = mission.personalityName ?? mission.personalityId;
  const primary =
    mission.status.verb === null ? null : primaryAction(mission.status.verb, mission.personalityId);
  /** The last three changes, newest first, each attributed to the personality that made them. */
  const recent = events
    .flatMap((e) => {
      const sentence = eventSentence(e, name);
      return sentence === null ? [] : [{ e, sentence }];
    })
    .slice(-3)
    .reverse();
  const pending = (kind: string): boolean =>
    kind === 'activate'
      ? control.activate.isPending
      : kind === 'pause'
        ? control.pause.isPending
        : kind === 'resume'
          ? control.resume.isPending
          : false;
  const run = (action: ReturnType<typeof primaryAction>): void => {
    if (action.kind === 'activate') {
      control.activate.mutate({ id, expectedCharterSha256: charterSha256 });
    } else if (action.kind === 'pause') control.pause.mutate({ id });
    else if (action.kind === 'resume') control.resume.mutate({ id });
    else if (action.kind === 'tab') setTab(action.tab);
  };

  return (
    <div className="mission-detail" data-mission-verb="show" data-testid="mission-detail">
      {/* Page order (plan missions, "What the page shows"): mark, name, title, the status sentence,
          one primary button, then everything else. No tab comes before the button. */}
      <div className="mission-personality" data-mission-personality={mission.personalityId}>
        <PersonalityMark personalityId={mission.personalityId} size={28} />
        <span className="mission-personality-name">{name}</span>
      </div>
      <h2 className="mission-title">{mission.title}</h2>
      <div className="mission-status" data-mission-status>
        <span className={`mission-state mission-state-${mission.state}`}>{mission.state}</span>
        <span className="mission-sentence" data-mission-sentence>
          {mission.status.sentence}
        </span>
      </div>
      {live.data ? <NowLine now={live.data.now} /> : null}
      {(mission.status.pausedClasses ?? []).map((p) => (
        <div key={p.class} className="mission-actions" data-mission-paused-class={p.class}>
          <button
            type="button"
            data-mission-verb="resume-class"
            disabled={resumeClass.isPending}
            onClick={() => resumeClass.mutate({ id, class: p.class })}
          >
            Resume {p.label.toLowerCase()}
          </button>
        </div>
      ))}
      {primary === null ? null : (
        <div className="mission-actions" data-mission-primary-row>
          {primary.kind === 'link' ? (
            <Link
              to={primary.to}
              className="mission-primary"
              data-mission-verb={primaryVerbAttr(primary)}
              data-mission-primary
            >
              {mission.status.verb}
            </Link>
          ) : (
            <button
              type="button"
              className="mission-primary"
              data-mission-verb={primaryVerbAttr(primary)}
              data-mission-primary
              disabled={pending(primary.kind)}
              onClick={() => run(primary)}
            >
              {mission.status.verb}
            </button>
          )}
        </div>
      )}
      <QuestionsPanel
        questions={questions.data?.questions ?? []}
        fyis={questions.data?.fyis ?? []}
        pending={answer.isPending}
        error={answer.error ? missionErrorText(answer.error, ACTIVATE_RELOAD_TEXT) : null}
        onAnswer={(questionId, option) => answer.mutate({ questionId, option })}
      />
      <WakesPanel wakes={questions.data?.wakes ?? []} />
      {failure ? (
        <div role="alert" className="mission-error">
          {missionErrorText(failure, ACTIVATE_RELOAD_TEXT)}
        </div>
      ) : null}
      <div className="mission-runs-on" data-mission-runs-on>
        Runs on: {runsOn.line}
      </div>
      <div className="mission-head">
        <span>
          {mission.levelLabel}. {mission.levelMeans}
        </span>
        <span>{mission.modeLabel}</span>
      </div>
      {mission.pausedReason || mission.pausedReasonCode || mission.stopReason ? (
        <details className="mission-why" data-mission-paused-code={mission.pausedReasonCode ?? ''}>
          <summary>Details</summary>
          {mission.pausedReason || mission.pausedReasonCode ? (
            <div className="mission-muted">
              Paused: {mission.pausedReason ?? mission.pausedReasonCode}
              {mission.pausedReason && mission.pausedReasonCode ? (
                <span className="mission-mono"> ({mission.pausedReasonCode})</span>
              ) : null}
            </div>
          ) : null}
          {mission.stopReason ? (
            <div className="mission-muted">Stopped: {mission.stopReason}</div>
          ) : null}
        </details>
      ) : null}
      {recent.length > 0 ? (
        <div className="mission-rows" data-mission-recent>
          {recent.map(({ e, sentence }) => (
            <div key={e.id} className="mission-row" data-recent-event={e.id}>
              <span className="mission-row-title">{sentence}</span>
              <span className="mission-muted">{e.at}</span>
            </div>
          ))}
        </div>
      ) : null}
      {/* The web side of `ethos missions watch` (plan B3): live work rows and the mission feed. */}
      <div className="mission-live" data-mission-verb="watch" data-mission-live>
        {live.data ? (
          <>
            <WorkRows items={live.data.items} />
            <MissionFeed rows={live.data.feed} />
          </>
        ) : (
          <div className="mission-muted">
            {live.error ? 'Live status is not available.' : 'Loading live status…'}
          </div>
        )}
      </div>
      <div className="mission-actions mission-secondary">
        {mission.state === 'draft' && primary?.kind !== 'activate' ? (
          <button
            type="button"
            data-mission-verb="activate"
            disabled={control.activate.isPending}
            onClick={() => run({ kind: 'activate' })}
          >
            Activate
          </button>
        ) : null}
        {mission.state === 'active' && primary?.kind !== 'pause' ? (
          <button
            type="button"
            data-mission-verb="pause"
            disabled={control.pause.isPending}
            onClick={() => run({ kind: 'pause' })}
          >
            Pause
          </button>
        ) : null}
        {mission.state === 'paused' && primary?.kind !== 'resume' ? (
          <button
            type="button"
            data-mission-verb="resume"
            disabled={control.resume.isPending}
            onClick={() => run({ kind: 'resume' })}
          >
            Resume
          </button>
        ) : null}
        {mission.state === 'active' || mission.state === 'paused' ? (
          <button
            type="button"
            data-mission-verb="stop"
            disabled={control.stop.isPending || confirmingStop}
            onClick={() => setConfirmingStop(true)}
          >
            Stop
          </button>
        ) : null}
        <button
          type="button"
          data-mission-verb="export"
          onClick={() =>
            downloadJson(`${mission.id}.json`, { mission, charterYaml, ideas, reports, events })
          }
        >
          Export
        </button>
        {canPromote ? (
          <button
            type="button"
            data-mission-verb="promote"
            disabled={level.promote.isPending}
            onClick={() => level.promote.mutate({ id })}
          >
            Promote
          </button>
        ) : null}
        {canDemote ? (
          <button
            type="button"
            data-mission-verb="demote"
            disabled={level.demote.isPending}
            onClick={() => level.demote.mutate({ id })}
          >
            Demote
          </button>
        ) : null}
      </div>
      {confirmingStop ? (
        <StopConfirm
          pending={control.stop.isPending}
          onConfirm={() => {
            control.stop.mutate({ id });
            setConfirmingStop(false);
          }}
          onCancel={() => setConfirmingStop(false)}
        />
      ) : null}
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
              {i.state === 'proposed' ? (
                <span className="mission-idea-actions">
                  {(['adopt', 'reject'] as const).map((decision) => (
                    <button
                      key={decision}
                      type="button"
                      data-mission-verb="idea"
                      data-idea-decision={decision}
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id, itemId: i.id, decision })}
                    >
                      {decision === 'adopt' ? 'Adopt' : 'Reject'}
                    </button>
                  ))}
                </span>
              ) : null}
              {i.state === 'failed' ? (
                <span className="mission-idea-actions">
                  <button
                    type="button"
                    data-mission-verb="idea"
                    data-idea-decision="retry"
                    disabled={decide.isPending}
                    onClick={() => decide.mutate({ id, itemId: i.id, decision: 'retry' })}
                  >
                    Retry
                  </button>
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {tab === 'reports' ? (
        <div className="mission-rows" data-mission-panel="reports">
          {reports.length === 0 ? <div className="mission-muted">No reports yet.</div> : null}
          {reports.map((r) => (
            <details key={r.id} className="mission-row" data-report-id={r.id}>
              <summary>
                <span className="mission-row-title">{r.kind}</span>{' '}
                <span className="mission-muted">
                  {r.sentAt ?? 'not sent'} · {r.state}
                </span>
              </summary>
              {r.bodyMd ? (
                <div className="mission-report-detail-body">{r.bodyMd}</div>
              ) : (
                <div className="mission-muted">No text.</div>
              )}
            </details>
          ))}
        </div>
      ) : null}
      {tab === 'actions' ? (
        <ActionsPanel
          actions={actions}
          pending={undo.isPending || redo.isPending}
          error={
            undo.error || redo.error
              ? missionErrorText(undo.error ?? redo.error, ACTIVATE_RELOAD_TEXT)
              : null
          }
          onUndo={(actionId) => {
            redo.reset();
            undo.mutate({ actionId });
          }}
          onRedo={(actionId) => {
            undo.reset();
            redo.mutate({ actionId });
          }}
        />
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
          choices={{
            levels: settings.data?.levels ?? [],
            maxAvailableLevel: settings.data?.maxAvailableLevel,
            modes: settings.data?.modes ?? [],
          }}
          lockedId={mission.id}
        />
      ) : null}
    </div>
  );
}
