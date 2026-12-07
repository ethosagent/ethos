export interface PanelWake {
  id: string;
  state: 'pending' | 'fired' | 'refused';
  source: 'cron' | 'event' | 'self';
  reason: string;
  eventRef: string | null;
  /** The budget refusal code of a `refused` wake. */
  refusal?: string | undefined;
  at: string;
}

const STATE_TEXT: Record<PanelWake['state'], string> = {
  pending: 'Waiting',
  fired: 'Started',
  refused: 'Refused',
};

const stateText = (w: PanelWake): string =>
  w.state === 'refused' && w.refusal ? `Refused (${w.refusal})` : STATE_TEXT[w.state];

/**
 * "Recent wakes": why the mission woke, newest first. Read-only. It is the web counterpart of
 * `ethos missions event <id> ci_failed <sha>`: that verb is the post-receive hook's, so a button
 * here would let a browser invent a CI failure. Renders nothing while there are no wakes. Pinned by
 * `pages/__tests__/missions-parity.test.ts` ("a wake shows why it fired").
 */
export function WakesPanel(props: { wakes: PanelWake[] }) {
  if (props.wakes.length === 0) return null;
  return (
    <div className="mission-rows" data-mission-wakes data-mission-verb="event">
      <div className="mission-muted">Recent wakes</div>
      {props.wakes.map((w) => (
        <div key={w.id} className="mission-row" data-wake-id={w.id}>
          <span>{w.reason}</span>
          <span className="mission-muted">
            {stateText(w)} ·{w.source} · {w.at}
          </span>
        </div>
      ))}
    </div>
  );
}
