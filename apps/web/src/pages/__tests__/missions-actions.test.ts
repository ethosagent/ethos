// @vitest-environment jsdom

// The mission Actions tab: each ledger row in plain words, and Undo / Redo only through a confirm that
// states the consequence (a user undid a push and a merge by mistake with one click each). `.test.ts`
// with createElement: the root vitest glob runs only `*.test.ts`.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ActionsPanel,
  actionSentence,
  actorWord,
  consequenceText,
  type PanelAction,
} from '../../components/missions/ActionsPanel';

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const PREV = '1234567aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ZERO = '0'.repeat(40);

const PUSH: PanelAction = {
  id: 'act-push',
  class: 'git_push',
  target: 'git:/srv/repos/app.git',
  state: 'done',
  parentActionId: null,
  undoable: true,
  createdAt: '2026-12-08T10:00:00.000Z',
  toolName: 'git_push',
  actor: 'mission:m1',
  goalTitle: 'Login page',
  branch: 'mission/g_faf5b3c013224ffa',
  sha: SHA,
  fromSha: null,
  redoable: false,
};
const MERGE: PanelAction = {
  ...PUSH,
  id: 'act-merge',
  class: 'git_merge',
  toolName: 'git_merge',
  branch: 'main',
  fromSha: ZERO,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(actions: PanelAction[]) {
  const onUndo = vi.fn();
  const onRedo = vi.fn();
  await act(async () => {
    root.render(
      createElement(ActionsPanel, { actions, pending: false, error: null, onUndo, onRedo }),
    );
  });
  return { onUndo, onRedo };
}
const q = (sel: string): HTMLButtonElement => {
  const el = container.querySelector<HTMLButtonElement>(sel);
  if (el === null) throw new Error(`no ${sel}`);
  return el;
};
const click = (sel: string) => act(async () => q(sel).click());

describe('Actions tab: plain words', () => {
  it('says what each row did, for which goal, by whom; the raw id stays in a mono line', async () => {
    await mount([PUSH, MERGE]);
    const text = container.textContent ?? '';
    expect(text).toContain('Pushed branch mission/g_faf5b3c013224ffa for goal "Login page"');
    expect(text).toContain('Merged abcdef1 into main for goal "Login page"');
    expect(text).toContain('by the mission');
    expect(container.querySelector('time')?.getAttribute('datetime')).toBe(PUSH.createdAt);
    expect(container.querySelector('.mission-mono.mission-muted')?.textContent).toContain(
      'act-push',
    );
  });

  it('names you for an owner actor and words undo and redo rows', () => {
    expect(actorWord('web:admin')).toBe('you');
    expect(actorWord('cli')).toBe('you');
    expect(actorWord('mission:m1')).toBe('the mission');
    const undo: PanelAction = { ...PUSH, id: 'u1', class: 'undo', parentActionId: PUSH.id };
    expect(actionSentence(undo, [PUSH, undo])).toBe(
      'Undid: Pushed branch mission/g_faf5b3c013224ffa for goal "Login page"',
    );
    expect(actionSentence({ ...MERGE, toolName: 'redo' })).toContain('again (redo)');
  });
});

describe('Actions tab: Undo and Redo need a confirm', () => {
  it('Undo of a merge opens a confirm that says main goes back to empty; the RPC runs only from it', async () => {
    const { onUndo } = await mount([MERGE]);
    await click('[data-action-undo="act-merge"]');
    expect(onUndo).not.toHaveBeenCalled();
    const confirm = container.querySelector('[data-action-confirm="undo"]')?.textContent ?? '';
    expect(confirm).toContain('main goes back to empty');
    expect(confirm).toContain('later goals that build on it cannot land until you redo it');
    await click('[data-mission-action="confirm-undo"]');
    expect(onUndo).toHaveBeenCalledWith('act-merge');
    expect(container.querySelector('[data-action-confirm]')).toBeNull();
  });

  it('Keep it as it is closes the confirm and runs nothing', async () => {
    const { onUndo } = await mount([PUSH]);
    await click('[data-action-undo="act-push"]');
    expect(container.textContent).toContain(
      'Deletes branch mission/g_faf5b3c013224ffa on the remote /srv/repos/app.git',
    );
    await click('[data-mission-action="cancel-undo"]');
    expect(onUndo).not.toHaveBeenCalled();
    expect(container.querySelector('[data-action-confirm]')).toBeNull();
  });

  it('an undone push offers Redo, with the same confirm treatment', async () => {
    const undone: PanelAction = { ...PUSH, state: 'undone', undoable: false, redoable: true };
    const { onRedo } = await mount([undone]);
    expect(container.querySelector('[data-action-undo]')).toBeNull();
    await click('[data-action-redo="act-push"]');
    expect(onRedo).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Pushes branch mission/g_faf5b3c013224ffa at abcdef1');
    await click('[data-mission-action="confirm-redo"]');
    expect(onRedo).toHaveBeenCalledWith('act-push');
  });

  it('the merge consequence names the previous head when main was not empty', () => {
    expect(consequenceText({ ...MERGE, fromSha: PREV }, 'undo')).toContain(
      'main goes back to 1234567',
    );
    expect(consequenceText(MERGE, 'redo')).toContain('fast-forward');
  });
});
