import { useState } from 'react';

export interface PanelAction {
  id: string;
  class: string;
  target: string;
  state: string;
  parentActionId: string | null;
  undoable: boolean;
  createdAt: string;
  toolName?: string | undefined;
  actor?: string | null | undefined;
  goalTitle?: string | null | undefined;
  branch?: string | null | undefined;
  sha?: string | null | undefined;
  fromSha?: string | null | undefined;
  redoable?: boolean | undefined;
}

export type ActionVerb = 'undo' | 'redo';

/** What each ledger state means to the owner, in a word. */
const STATE_WORD: Readonly<Record<string, string>> = {
  intent: 'in progress',
  done: 'done',
  failed: 'failed',
  undone: 'undone',
  undo_failed: 'undo failed',
  unresolved: 'needs a look',
};

const ZERO_SHA = /^0+$/;
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : 'a commit');
const remoteOf = (target: string): string => (target.startsWith('git:') ? target.slice(4) : target);
const forGoal = (a: PanelAction): string => (a.goalTitle ? ` for goal "${a.goalTitle}"` : '');
const isRedo = (a: PanelAction): boolean => a.toolName === 'redo';

/** Who recorded the row: the mission itself, or you (the CLI, the web session or an owner chat). */
export function actorWord(actor: string | null | undefined): string | null {
  if (!actor) return null;
  if (actor.startsWith('mission:')) return 'the mission';
  if (actor === 'cli' || actor === 'web:admin' || actor.startsWith('owner:')) return 'you';
  return actor;
}

/** A local, readable time; the raw ISO string when it does not parse. */
export function readableTime(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t)
    ? iso
    : new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** One row in plain words: what happened, to what, for which goal. */
export function actionSentence(a: PanelAction, all: readonly PanelAction[] = []): string {
  const again = isRedo(a) ? ' again (redo)' : '';
  switch (a.class) {
    case 'git_push':
      return `Pushed branch ${a.branch ?? '(unknown)'}${forGoal(a)}${again}`;
    case 'git_merge':
      return `Merged ${short(a.sha)} into ${a.branch ?? 'the default branch'}${forGoal(a)}${again}`;
    case 'undo': {
      const parent = all.find((p) => p.id === a.parentActionId);
      return parent ? `Undid: ${actionSentence(parent, all)}` : 'Undid an earlier action';
    }
    case 'pr_open':
      return `Opened pull request ${a.target}${forGoal(a)}`;
    case 'pr_merge':
      return `Merged pull request ${a.target}${forGoal(a)}`;
    case 'deploy':
      return `Deployed to ${a.target}${forGoal(a)}`;
    case 'rollback':
      return `Rolled back ${a.target}`;
    default:
      return `${a.class.replaceAll('_', ' ')} ${a.target}`;
  }
}

/** The concrete consequence of pressing Undo or Redo on `a`, said before it happens. */
export function consequenceText(a: PanelAction, verb: ActionVerb): string {
  const branch = a.branch ?? 'the branch';
  if (verb === 'undo') {
    if (a.class === 'git_merge') {
      const back = a.fromSha && !ZERO_SHA.test(a.fromSha) ? short(a.fromSha) : 'empty';
      return `${branch} goes back to ${back}. This goal's work leaves ${branch}, and later goals that build on it cannot land until you redo it.`;
    }
    if (a.class === 'git_push') {
      return `Deletes branch ${branch} on the remote ${remoteOf(a.target)}. The mission's own copy of the commit is kept.`;
    }
    return `Runs the recorded undo of: ${actionSentence(a)}. This cannot be redone from here.`;
  }
  if (a.class === 'git_merge') {
    return `${branch} moves forward to ${short(a.sha)} again, only if that is a fast-forward and the goal is still verified at that commit. Later goals can land on it again.`;
  }
  return `Pushes branch ${branch} at ${short(a.sha)} to the remote ${remoteOf(a.target)} again, from the mission's staging copy, only if the goal is still verified at that commit.`;
}

/** The confirm shown after Undo or Redo is pressed. The panel calls `onUndo` / `onRedo` only from here. */
export function ActionConfirm(props: {
  action: PanelAction;
  verb: ActionVerb;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="alertdialog" className="mission-error" data-action-confirm={props.verb}>
      <div>{consequenceText(props.action, props.verb)}</div>
      <div className="mission-actions">
        <button
          type="button"
          data-mission-action={`confirm-${props.verb}`}
          disabled={props.pending}
          onClick={props.onConfirm}
        >
          {props.verb === 'undo' ? 'Undo it' : 'Redo it'}
        </button>
        <button type="button" data-mission-action={`cancel-${props.verb}`} onClick={props.onCancel}>
          Keep it as it is
        </button>
      </div>
    </div>
  );
}

/**
 * The mission's ledger actions, newest first, in plain words: what happened, for which goal, who did
 * it and when (the raw id stays in a mono line). Undo and Redo each open a confirm that says the
 * consequence; the RPC runs only from that confirm. Presentational; `MissionDetail` owns the RPCs and
 * shows a refusal as a plain sentence (`missionErrorText`). Counterparts of
 * `ethos missions undo|redo <id> <actionId>`. Pinned by `pages/__tests__/missions-actions.test.ts`.
 */
export function ActionsPanel(props: {
  actions: PanelAction[];
  pending: boolean;
  error: string | null;
  onUndo: (actionId: string) => void;
  onRedo: (actionId: string) => void;
}) {
  const [confirming, setConfirming] = useState<{ id: string; verb: ActionVerb } | null>(null);
  return (
    <div className="mission-rows" data-mission-panel="actions">
      {props.error ? (
        <div role="alert" className="mission-error">
          {props.error}
        </div>
      ) : null}
      {props.actions.length === 0 ? <div className="mission-muted">No actions yet.</div> : null}
      {props.actions.map((a) => {
        const who = actorWord(a.actor);
        const open = confirming?.id === a.id ? confirming.verb : null;
        return (
          <div key={a.id} className="mission-row" data-action-id={a.id}>
            <span className="mission-row-title">{actionSentence(a, props.actions)}</span>
            <span className="mission-muted">
              {STATE_WORD[a.state] ?? a.state}
              {who ? ` · by ${who}` : ''} ·{' '}
              <time className="mission-mono" dateTime={a.createdAt}>
                {readableTime(a.createdAt)}
              </time>
            </span>
            <span className="mission-mono mission-muted">
              {a.id} · {a.class} · {a.target}
              {a.parentActionId
                ? ` · ${a.class === 'undo' ? 'undoes' : isRedo(a) ? 'redoes' : 'follows'} ${a.parentActionId}`
                : ''}
            </span>
            {a.undoable || a.redoable ? (
              <span className="mission-actions">
                {a.undoable ? (
                  <button
                    type="button"
                    data-mission-verb="undo"
                    data-action-undo={a.id}
                    disabled={props.pending || open !== null}
                    onClick={() => setConfirming({ id: a.id, verb: 'undo' })}
                  >
                    Undo
                  </button>
                ) : null}
                {a.redoable ? (
                  <button
                    type="button"
                    data-mission-verb="redo"
                    data-action-redo={a.id}
                    disabled={props.pending || open !== null}
                    onClick={() => setConfirming({ id: a.id, verb: 'redo' })}
                  >
                    Redo
                  </button>
                ) : null}
              </span>
            ) : null}
            {open !== null ? (
              <ActionConfirm
                action={a}
                verb={open}
                pending={props.pending}
                onConfirm={() => {
                  if (open === 'undo') props.onUndo(a.id);
                  else props.onRedo(a.id);
                  setConfirming(null);
                }}
                onCancel={() => setConfirming(null)}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
