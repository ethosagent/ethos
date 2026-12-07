// `missions/undo`, `missions/promote` and `missions/demote` (plan missions Task 3.4, UI parity): the
// web undoes a ledger action and moves a level as `web:admin`, never as an actor the body names.
// The harness is missions-rpc-fixtures.ts.

import { FsStorage } from '@ethosagent/storage-fs';
import {
  MissionsGetOutputSchema,
  MissionsLevelOutputSchema,
  MissionsUndoOutputSchema,
} from '@ethosagent/web-contracts';
import { createStandaloneMissions, type MissionsRuntime } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { SAME, useMissionsRpc } from './missions-rpc-fixtures';

const DONE = {
  ok: true as const,
  action: { id: 'a-92', class: 'undo', parentActionId: 'a-91', state: 'done' },
};

describe('missions RPC undo, promote and demote', () => {
  const h = useMissionsRpc();
  const { boot, call, as, bodyAs, errorOf, seedMission, personalities } = h;

  const withUndo = (undo: (...a: unknown[]) => Promise<unknown>): MissionsRuntime =>
    ({ undoAction: undo }) as unknown as MissionsRuntime;

  it('undo answers 200 with the new undo action and runs as web:admin', async () => {
    const calls: unknown[][] = [];
    await boot({
      missions: withUndo(async (...a) => {
        calls.push(a);
        return DONE;
      }),
    });
    const res = await call('missions/undo', { actionId: 'a-91' }, as());
    expect(res.status).toBe(200);
    expect(await bodyAs(res, MissionsUndoOutputSchema)).toEqual({
      action: { id: 'a-92', class: 'undo', parentActionId: 'a-91', state: 'done' },
    });
    expect(calls).toEqual([['a-91', 'web:admin']]);
  });

  it('irreversible and already undone are 409 CONFLICT with their reason in plain words', async () => {
    for (const [code, reason, words] of [
      ['not_reversible', 'irreversible', /cannot be undone/],
      ['no_undo_port', 'irreversible', /cannot be undone/],
      ['already_undone', 'already_undone', /already undone/],
    ] as const) {
      await boot({ missions: withUndo(async () => ({ ok: false, code })) });
      const res = await call('missions/undo', { actionId: 'a-91' }, as());
      expect(res.status).toBe(409);
      const err = await errorOf(res);
      expect(err.code).toBe('CONFLICT');
      expect(err.data?.reason).toBe(reason);
      expect(err.message).toMatch(words);
    }
  });

  it('an unknown action is 404, a non-owner refusal 403, a held lock a 5xx', async () => {
    await boot({ missions: withUndo(async () => ({ ok: false, code: 'not_found' })) });
    expect((await call('missions/undo', { actionId: 'x' }, as())).status).toBe(404);
    await boot({ missions: withUndo(async () => ({ ok: false, code: 'owner_required' })) });
    expect((await call('missions/undo', { actionId: 'x' }, as())).status).toBe(403);
    await boot({ missions: withUndo(async () => null) });
    expect((await call('missions/undo', { actionId: 'x' }, as())).status).toBeGreaterThanOrEqual(
      500,
    );
  });

  it('a body actor is refused (400) and nothing is undone; a bearer key is 403 on all three', async () => {
    const calls: unknown[] = [];
    await boot({
      missions: withUndo(async (...a) => {
        calls.push(a);
        return DONE;
      }),
    });
    const res = await call('missions/undo', { actionId: 'a-91', actor: 'owner:slack:U1' }, as());
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
    const { secret } = await h.apiKeys.create({ name: 'k', scopes: ['sessions:read'] });
    const headers = { authorization: `Bearer ${secret}`, ...SAME };
    for (const [path, input] of [
      ['missions/undo', { actionId: 'a-91' }],
      ['missions/promote', { id: 'm1' }],
      ['missions/demote', { id: 'm1' }],
    ] as const) {
      expect((await call(path, input, headers)).status).toBe(403);
    }
  });

  describe('levels, on a real runtime', () => {
    const real = () =>
      createStandaloneMissions({
        storage: new FsStorage(),
        dataDir: h.dataDir,
        personalities: personalities(),
        probes: { personalityExists: async () => true, llmKeyPresent: async () => true },
      });

    it('demote at level 0 is 409 level_minimum; promote above the charter is 409 level_above_charter', async () => {
      await seedMission();
      const standalone = real();
      await boot({ missions: standalone.missions });
      const down = await call('missions/demote', { id: 'm1' }, as());
      expect(down.status).toBe(409);
      expect((await errorOf(down)).data?.reason).toBe('level_minimum');
      const up = await call('missions/promote', { id: 'm1' }, as());
      expect(up.status).toBe(409);
      const err = await errorOf(up);
      expect(err.data?.reason).toBe('level_above_charter');
      expect(err.message).toMatch(/edit the charter/);
      expect((await call('missions/promote', { id: 'nope' }, as())).status).toBe(404);
      await standalone.dispose();
    });

    it('a level 1 mission demotes to 0 and promotes back, and get carries actions and the charter level', async () => {
      await seedMission();
      const standalone = real();
      const { view } = await standalone.missions.open();
      const row = view.getMission('m1');
      if (row === null) throw new Error('seed missing');
      // Level moves only need the row and the charter file; make both say 1 the way a save would.
      const saved = await standalone.missions.save({
        yaml: (await new FsStorage().read(`${h.dataDir}/missions/m1/charter.yaml`))?.replace(
          'level: 0',
          'level: 1\nworkspace: { provider: docker }',
        ) as string,
        actor: { id: 'cli' },
        confirmWiden: true,
      });
      if (!saved.ok) throw new Error(`level 1 save failed: ${saved.code} ${saved.message}`);
      await boot({ missions: standalone.missions });
      const down = await bodyAs(
        await call('missions/demote', { id: 'm1' }, as()),
        MissionsLevelOutputSchema,
      );
      expect(down).toEqual({ mission: { id: 'm1', level: 0, from: 1 } });
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.mission.level).toBe(0);
      expect(got.charterLevel).toBe(1);
      expect(got.actions).toEqual([]);
      const up = await bodyAs(
        await call('missions/promote', { id: 'm1' }, as()),
        MissionsLevelOutputSchema,
      );
      expect(up).toEqual({ mission: { id: 'm1', level: 1, from: 0 } });
      const events = (await standalone.missions.open()).view
        .listEvents('m1')
        .filter((e) => e.kind === 'level_changed' && e.actor === 'web:admin');
      expect(events.map((e) => JSON.parse(e.payloadJson))).toEqual([
        expect.objectContaining({ from: 1, to: 0 }),
        expect.objectContaining({ from: 0, to: 1 }),
      ]);
      await standalone.dispose();
    });
  });
});
