// `ethos missions undo`, `promote` and `demote` (plan missions Task 3.4): the owner terminal acts as
// `cli` through the one undo path (`MissionsRuntime.undoAction`) and `moveMissionLevel`; an agent's
// shell cannot.

import { describe, expect, it, vi } from 'vitest';
import { runMissionsCommand } from '../missions';
import { dataDir, env, errorOf, seed, standalone, storage } from './missions-cli-fixtures';

const LEVEL_ONE = `id: lvl
title: Level one
personality: engineer
outcome: ship
level: 1
mode: standard
versions: [{ id: v0, done_when: works }]
workspace: { provider: docker }
grant: {}
stop: { ends_on: ${new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)} }
`;

function go(args: string[], undoAction = vi.fn(), shellEnv?: Record<string, string>) {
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
    decideIdea: standalone.missions.decideIdea,
    openQuestions: async () => [],
    recentFyis: async () => [],
    answerQuestion: vi.fn(),
    undoAction,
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
  action: { id: 'a-92', class: 'undo', parentActionId: 'a-91', state: 'done' },
};

describe('ethos missions undo', () => {
  it('undoes the action as the actor cli and prints the new undo action', async () => {
    await seed();
    const undoAction = vi.fn(async () => DONE);
    const out = await go(['undo', 'habit-coach', 'a-91'], undoAction);
    expect(undoAction).toHaveBeenCalledWith('a-91', 'cli');
    expect(out.lines).toEqual(['a-91: undone (undo action a-92)']);
    expect(out.data).toEqual({ action: DONE.action });
  });

  it('says why in a sentence for irreversible and already undone, and nothing is changed', async () => {
    await seed();
    for (const [code, reason, words] of [
      ['not_reversible', 'irreversible', /cannot be undone/],
      ['already_undone', 'already_undone', /already undone/],
    ] as const) {
      const err = await errorOf(
        go(
          ['undo', 'habit-coach', 'a-91'],
          vi.fn(async () => ({ ok: false as const, code })),
        ),
      );
      expect(err.cause).toMatch(words);
      expect(err.details).toEqual({ reason });
    }
  });

  it('an action that is not in this mission is NOT_FOUND and the undo does not run', async () => {
    await seed();
    const undoAction = vi.fn(async () => DONE);
    const err = await errorOf(go(['undo', 'habit-coach', 'a-1'], undoAction));
    expect(err.code).toBe('NOT_FOUND');
    expect(undoAction).not.toHaveBeenCalled();
  });

  it('needs a mission id and an action id; a held lock is DB_BUSY', async () => {
    await seed();
    expect((await errorOf(go(['undo', 'habit-coach']))).code).toBe('INVALID_INPUT');
    expect(
      (
        await errorOf(
          go(
            ['undo', 'habit-coach', 'a-91'],
            vi.fn(async () => null),
          ),
        )
      ).code,
    ).toBe('DB_BUSY');
  });

  it('is refused from an agent shell and the undo never runs', async () => {
    await seed();
    const undoAction = vi.fn(async () => DONE);
    const err = await errorOf(
      go(['undo', 'habit-coach', 'a-91'], undoAction, { ETHOS_AGENT_SHELL: '1' }),
    );
    expect(err.code).toBe('FORBIDDEN');
    expect(err.details).toEqual({ reason: 'owner_terminal_required' });
    expect(undoAction).not.toHaveBeenCalled();
  });
});

describe('ethos missions promote and demote', () => {
  it('demote at level 0 and promote above the charter are refused with their reasons', async () => {
    await seed();
    const down = await errorOf(go(['demote', 'habit-coach']));
    expect(down.details).toEqual({ reason: 'level_minimum' });
    const up = await errorOf(go(['promote', 'habit-coach']));
    expect(up.details).toEqual({ reason: 'level_above_charter' });
    const { view } = await standalone.missions.open();
    expect(view.getMission('habit-coach')?.level).toBe(0);
  });

  it('demote lowers level 1 to 0 as cli with a level_changed event, and promote raises it back, never past the charter', async () => {
    const saved = await standalone.missions.save({ yaml: LEVEL_ONE, actor: { id: 'cli' } });
    if (!saved.ok) throw new Error(`level 1 charter did not save: ${saved.code} ${saved.message}`);
    // A draft: activating a level 1 mission needs the sandbox posture, which this fixture lacks;
    // the level moves do not.
    const down = await go(['demote', 'lvl']);
    expect(down.lines).toEqual(['lvl: level 1 -> 0']);
    let { view } = await standalone.missions.open();
    expect(view.getMission('lvl')?.level).toBe(0);
    const moved = view.listEvents('lvl').filter((e) => e.kind === 'level_changed');
    expect(moved.at(-1)?.actor).toBe('cli');
    expect(JSON.parse(moved.at(-1)?.payloadJson ?? '{}')).toMatchObject({ from: 1, to: 0 });

    const up = await go(['promote', 'lvl']);
    expect(up.lines).toEqual(['lvl: level 0 -> 1']);
    ({ view } = await standalone.missions.open());
    expect(view.getMission('lvl')?.level).toBe(1);
    const again = await errorOf(go(['promote', 'lvl']));
    // Level 2 is available now, but the charter file asks for 1: a promote never passes the charter.
    expect(again.details).toEqual({ reason: 'level_above_charter' });
  });

  it('both are refused from an agent shell, and an unknown mission is NOT_FOUND', async () => {
    await seed();
    for (const verb of ['promote', 'demote']) {
      const err = await errorOf(go([verb, 'habit-coach'], vi.fn(), { ETHOS_AGENT_SHELL: '1' }));
      expect(err.details).toEqual({ reason: 'owner_terminal_required' });
    }
    expect((await errorOf(go(['demote', 'nope']))).code).toBe('NOT_FOUND');
  });
});
