export interface PanelAction {
  id: string;
  class: string;
  target: string;
  state: string;
  parentActionId: string | null;
  undoable: boolean;
  createdAt: string;
}

/** What each ledger state means to the owner, in a word. */
const STATE_WORD: Readonly<Record<string, string>> = {
  intent: 'in progress',
  done: 'done',
  failed: 'failed',
  undone: 'undone',
  undo_failed: 'undo failed',
  unresolved: 'needs a look',
};

/**
 * The mission's ledger actions, newest first: what it did, where, and when, with an Undo button on
 * each one that can be reversed and has not been. Presentational; `MissionDetail` owns the RPC and
 * shows a refused undo as a plain sentence (`missionErrorText`). Counterpart of
 * `ethos missions undo <id> <actionId>`. Pinned by `pages/__tests__/missions-actions.test.ts`.
 */
export function ActionsPanel(props: {
  actions: PanelAction[];
  pending: boolean;
  error: string | null;
  onUndo: (actionId: string) => void;
}) {
  return (
    <div className="mission-rows" data-mission-panel="actions">
      {props.error ? (
        <div role="alert" className="mission-error">
          {props.error}
        </div>
      ) : null}
      {props.actions.length === 0 ? <div className="mission-muted">No actions yet.</div> : null}
      {props.actions.map((a) => (
        <div key={a.id} className="mission-row" data-action-id={a.id}>
          <span className="mission-row-title">
            {a.class} <span className="mission-mono">{a.target}</span>
          </span>
          <span className="mission-muted">
            {STATE_WORD[a.state] ?? a.state} · {a.createdAt}
            {a.parentActionId ? ` · undoes ${a.parentActionId}` : ''}
          </span>
          {a.undoable ? (
            <button
              type="button"
              data-mission-verb="undo"
              data-action-undo={a.id}
              disabled={props.pending}
              onClick={() => props.onUndo(a.id)}
            >
              Undo
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
