import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { CharterEditor } from '../components/missions/CharterEditor';
import { EmptyState } from '../components/ui/EmptyState';
import { LoadingState } from '../components/ui/LoadingState';
import { PersonalityMark } from '../components/ui/PersonalityMark';
import { useMissionList, useMissionsSettings } from '../features/missions/api/queries';
import { NEW_CHARTER_DRAFT } from '../features/missions/charter-form';
import { usePersonalityList } from '../features/personalities/api/queries';

type MissionRow = NonNullable<ReturnType<typeof useMissionList>['data']>['missions'][number];

/** Where a mission's page lives: under the personality when the list is, else the Library. */
function detailBase(pathname: string): string {
  const at = pathname.indexOf('/missions');
  return at < 0 ? '/missions' : pathname.slice(0, at + '/missions'.length);
}

function Row({ m, base }: { m: MissionRow; base: string }) {
  return (
    <Link to={`${base}/${m.id}`} className="missions-item" data-mission-id={m.id}>
      <span className="missions-item-title">{m.title}</span>
      <span className="missions-item-meta">
        {/* Status colour is always paired with the sentence (DESIGN.md). */}
        <span className={`mission-state mission-state-${m.state}`}>{m.state}</span>
        <span data-mission-sentence>{m.status.sentence}</span>
        {m.ideasProposed > 0 ? (
          <span data-ideas-waiting>{m.ideasProposed} ideas waiting for you</span>
        ) : null}
      </span>
    </Link>
  );
}

function PersonalityHead({ id, name }: { id: string; name: string }) {
  return (
    <div className="mission-personality" data-mission-personality={id}>
      <PersonalityMark personalityId={id} size={24} />
      <span className="mission-personality-name">{name}</span>
    </div>
  );
}

// Missions, two altitudes of one page (plan missions Task 1.10, same pattern as Initiatives):
// `/p/:personalityId/missions` is that personality's missions as rows, with "<Name> has no mission."
// and New mission when it has none; `/missions` is the Library list grouped by personality. Rows,
// not cards. The sentence on each row is the server's `renderMissionStatus`, not composed here.
// Controls live on a mission's page. Pinned by `pages/__tests__/missions-page.test.ts`.
export function Missions() {
  const { personalityId } = useParams<{ personalityId?: string }>();
  const { pathname } = useLocation();
  const list = useMissionList();
  const settings = useMissionsSettings();
  const personalities = usePersonalityList();
  const [creating, setCreating] = useState(false);

  if (list.isLoading) return <LoadingState label="Loading missions…" />;
  if (list.error || !list.data) {
    return (
      <div role="alert" className="mission-error">
        {list.error instanceof Error ? list.error.message : 'Could not load missions.'}
      </div>
    );
  }
  const { enabled } = list.data;
  const base = detailBase(pathname);
  const choices = {
    levels: settings.data?.levels ?? [],
    maxAvailableLevel: settings.data?.maxAvailableLevel,
    modes: settings.data?.modes ?? [],
  };
  const names = new Map((personalities.data?.items ?? []).map((p) => [p.id, p.name]));
  const nameOf = (id: string, fallback?: string | null): string => names.get(id) ?? fallback ?? id;

  const missions = list.data.missions.filter(
    (m) => personalityId === undefined || m.personalityId === personalityId,
  );
  // The Library groups by personality, in the order each first appears.
  const groups = new Map<string, MissionRow[]>();
  for (const m of missions)
    groups.set(m.personalityId, [...(groups.get(m.personalityId) ?? []), m]);
  const scopeName = personalityId === undefined ? null : nameOf(personalityId);
  const newMission = (
    <button
      type="button"
      className="mission-primary"
      data-mission-action="new-mission"
      aria-pressed={creating}
      onClick={() => setCreating(!creating)}
    >
      New mission
    </button>
  );

  return (
    <div className="missions-page" data-mission-verb="list">
      {enabled ? null : (
        <div className="mission-off" data-mission-off>
          Missions are off. Turn them on in Settings, Automation, Missions.
        </div>
      )}
      {personalityId !== undefined && scopeName !== null ? (
        <PersonalityHead id={personalityId} name={scopeName} />
      ) : null}
      {missions.length === 0 ? null : <div className="mission-actions">{newMission}</div>}
      {creating ? (
        <CharterEditor
          initial={
            personalityId === undefined
              ? NEW_CHARTER_DRAFT
              : { ...NEW_CHARTER_DRAFT, personality: personalityId }
          }
          choices={choices}
          {...(personalityId !== undefined ? { lockedPersonality: personalityId } : {})}
        />
      ) : null}
      <div className="missions-list">
        {missions.length === 0 ? (
          <EmptyState
            title={scopeName === null ? 'No missions yet.' : `${scopeName} has no mission.`}
            hint={
              scopeName === null
                ? 'Open a personality and start one there.'
                : `Give ${scopeName} an outcome and an end date. It starts by planning only.`
            }
            action={newMission}
          />
        ) : null}
        {personalityId !== undefined
          ? missions.map((m) => <Row key={m.id} m={m} base={base} />)
          : [...groups.entries()].map(([id, rows]) => (
              <div key={id} className="missions-group" data-mission-group={id}>
                <PersonalityHead id={id} name={nameOf(id, rows[0]?.personalityName)} />
                {rows.map((m) => (
                  <Row key={m.id} m={m} base={base} />
                ))}
              </div>
            ))}
      </div>
    </div>
  );
}
