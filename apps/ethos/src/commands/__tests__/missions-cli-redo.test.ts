// `ethos missions redo <id> <actionId>`: the owner terminal re-applies an undone push or merge as
// `cli` through the one redo path (`MissionsRuntime.redoAction`); an agent's shell cannot.

import { describe, expect, it, vi } from 'vitest';
import { runMissionsCommand } from '../missions';
import { dataDir, env, errorOf, seed, standalone, storage } from './missions-cli-fixtures';

function go(args: string[], redoAction = vi.fn(), shellEnv?: Record<string, string>) {
  const missions = {
    open: async () => {
      const opened = await standalone.missions.open();
      return {
        ...opened,
        view: { ...opened.view, listActions: () => [{ id: 'a-91' }] },
      } as never;
    },
    transition: standalone.missions.transition,
    save: standalone.missions.save,
    undoAction: vi.fn(),
    redoAction,
  };
  return runMissionsCommand(args, {
    missions: missions as never,
    storage,
    dataDir,
    env,
    ...(shellEnv ? { shellEnv } : {}),
  });
}

const DONE = {
  ok: true as const,
  action: { id: 'a-93', class: 'git_merge', parentActionId: 'a-91', state: 'done' },
};

describe('ethos missions redo', () => {
  it('redoes the action as the actor cli and prints the new redo action', async () => {
    await seed();
    const redoAction = vi.fn(async () => DONE);
    const out = await go(['redo', 'habit-coach', 'a-91'], redoAction);
    expect(redoAction).toHaveBeenCalledWith('a-91', 'cli');
    expect(out.lines).toEqual(['a-91: redone (redo action a-93)']);
    expect(out.data).toEqual({ action: DONE.action });
  });

  it('says why in a plain sentence when main moved, and names the reason', async () => {
    await seed();
    const err = await errorOf(
      go(
        ['redo', 'habit-coach', 'a-91'],
        vi.fn(async () => ({ ok: false as const, code: 'not_fast_forward' })),
      ),
    );
    expect(err.cause).toMatch(/Main has moved/);
    expect(err.details).toEqual({ reason: 'not_fast_forward' });
  });

  it('an unknown action is NOT_FOUND, a missing action id is INVALID_INPUT, a held lock is DB_BUSY', async () => {
    await seed();
    const redoAction = vi.fn(async () => DONE);
    expect((await errorOf(go(['redo', 'habit-coach', 'a-1'], redoAction))).code).toBe('NOT_FOUND');
    expect((await errorOf(go(['redo', 'habit-coach'], redoAction))).code).toBe('INVALID_INPUT');
    expect(redoAction).not.toHaveBeenCalled();
    const busy = await errorOf(
      go(
        ['redo', 'habit-coach', 'a-91'],
        vi.fn(async () => null),
      ),
    );
    expect(busy.code).toBe('DB_BUSY');
  });

  it('is refused from an agent shell and the redo never runs', async () => {
    await seed();
    const redoAction = vi.fn(async () => DONE);
    const err = await errorOf(
      go(['redo', 'habit-coach', 'a-91'], redoAction, { ETHOS_AGENT_SHELL: '1' }),
    );
    expect(err.code).toBe('FORBIDDEN');
    expect(err.details).toEqual({ reason: 'owner_terminal_required' });
    expect(redoAction).not.toHaveBeenCalled();
  });
});
