import {
  MISSION_PHASE_ICONS,
  MISSION_ROLE_LABELS,
  type MissionLiveItem,
} from '@ethosagent/web-contracts';
import { Link } from 'react-router-dom';
import { phaseTone } from './live-tone';

// The mission's work, one dense row per item (plan B3; rows, not cards): `n. title`, the goal's phase
// word with its icon, the reason, and "Open goal" when the item has a goal (`/goals/:id` redirects to
// the goal page). The goal's own steps are not shown here: the goal page has them. The phase word is
// the server's `label`, the same word `ethos missions show` and `watch` print.

/** "Verification: Verify v1 on main", "Fix: …", or the bare title for plan work. */
export function workTitle(item: Pick<MissionLiveItem, 'role' | 'title'>): string {
  const role = MISSION_ROLE_LABELS[item.role];
  return role === '' ? item.title : `${role}: ${item.title}`;
}

function EthosBugAlert({ item }: { item: MissionLiveItem }) {
  return (
    <div role="alert" className="mission-ethos-bug mission-tone-error" data-ethos-bug={item.id}>
      <span aria-hidden="true">✗</span>
      <span>
        Item {item.n} '{item.title}' looks like an Ethos bug. The mission parked it and will not
        retry it on its own. {item.reason ?? ''}
      </span>
      {item.goalId ? <Link to={`/goals/${item.goalId}`}>Open goal</Link> : null}
    </div>
  );
}

export function WorkRows({ items }: { items: readonly MissionLiveItem[] }) {
  const bugs = items.filter((i) => i.ethosBug === true);
  return (
    <section className="mission-work" data-mission-work aria-label="Work">
      <h3 className="mission-section-label">Work</h3>
      {bugs.map((i) => (
        <EthosBugAlert key={i.id} item={i} />
      ))}
      {items.length === 0 ? <div className="mission-muted">No work adopted yet.</div> : null}
      {items.map((i) => {
        const tone = phaseTone(i.phase, i.ethosBug);
        return (
          <div
            key={i.id}
            className="mission-work-row"
            data-work-item={i.id}
            data-work-phase={i.phase}
            data-work-role={i.role}
          >
            <span className="mission-work-title">
              {i.n}. {workTitle(i)}
            </span>
            <span className={`mission-work-phase mission-tone-${tone}`}>
              <span aria-hidden="true">{MISSION_PHASE_ICONS[i.phase]}</span> {i.label}
              {i.attempt === undefined ? '' : ` · attempt ${i.attempt}`}
            </span>
            {i.reason ? <span className="mission-work-reason">{i.reason}</span> : null}
            {i.goalId ? (
              <Link
                className="mission-work-link"
                to={`/goals/${i.goalId}`}
                data-work-goal={i.goalId}
              >
                Open goal
              </Link>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
