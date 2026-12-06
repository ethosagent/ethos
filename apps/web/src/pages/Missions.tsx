import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CharterEditor } from '../components/missions/CharterEditor';
import { EmptyState } from '../components/ui/EmptyState';
import { LoadingState } from '../components/ui/LoadingState';
import { useMissionList, useMissionsSettings } from '../features/missions/api/queries';
import { NEW_CHARTER_DRAFT } from '../features/missions/charter-form';

// Missions: the list of missions as rows (not cards), and the place a new one is written and
// checked. Counterpart of `ethos missions list` and `preflight`. Controls live on a mission's page.
export function Missions() {
  const list = useMissionList();
  const settings = useMissionsSettings();
  const [creating, setCreating] = useState(false);

  if (list.isLoading) return <LoadingState label="Loading missions…" />;
  if (list.error || !list.data) {
    return (
      <div role="alert" className="mission-error">
        {list.error instanceof Error ? list.error.message : 'Could not load missions.'}
      </div>
    );
  }
  const { enabled, missions } = list.data;
  const choices = {
    levels: settings.data?.levels ?? [],
    modes: settings.data?.modes ?? [],
  };

  return (
    <div className="missions-page" data-mission-verb="list">
      {enabled ? null : (
        <div className="mission-off" data-mission-off>
          Missions are off. Turn them on in Settings, Automation, Missions.
        </div>
      )}
      <div className="mission-actions">
        <button type="button" aria-pressed={creating} onClick={() => setCreating(!creating)}>
          New mission
        </button>
      </div>
      {creating ? <CharterEditor initial={NEW_CHARTER_DRAFT} choices={choices} /> : null}
      <div className="missions-list">
        {missions.length === 0 ? (
          <EmptyState
            title="No missions yet."
            hint="A mission is a goal the agent works toward over days. Start one above."
          />
        ) : null}
        {missions.map((m) => (
          <Link
            key={m.id}
            to={`/missions/${m.id}`}
            className="missions-item"
            data-mission-id={m.id}
          >
            <span className="missions-item-title">{m.title}</span>
            <span className="missions-item-meta">
              <span className={`mission-state mission-state-${m.state}`}>{m.state}</span>
              <span>{m.personalityId}</span>
              <span>{m.levelLabel}</span>
              <span>{m.modeLabel}</span>
              {m.ideasProposed > 0 ? (
                <span data-ideas-waiting>{m.ideasProposed} ideas waiting for you</span>
              ) : null}
            </span>
          </Link>
        ))}
      </div>
    </div>
  );
}
