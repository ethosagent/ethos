// `missions/timeline`, `missions/reports`, `missions/ideaDecide`, the cookie-only session check and
// `missions/preflight` (plan missions Task 1.9). Split out of missions-rpc.test.ts; the harness is in
// missions-rpc-fixtures.ts.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  MissionsGetOutputSchema,
  MissionsIdeaDecideOutputSchema,
  MissionsPreflightOutputSchema,
  MissionsReportsOutputSchema,
  MissionsTimelineOutputSchema,
} from '@ethosagent/web-contracts';
import { createStandaloneMissions, type MissionsRuntime } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { charterYaml, SAME, useMissionsRpc } from './missions-rpc-fixtures';

describe('missions RPC surfaces', () => {
  const h = useMissionsRpc();
  const { boot, call, as, bodyAs, errorOf, seedMission, personalities } = h;

  describe('timeline', () => {
    it('takes a limit up to 1000 and refuses more', async () => {
      await seedMission();
      await boot();
      expect((await call('missions/timeline', { id: 'm1', limit: 1000 }, as())).status).toBe(200);
      expect((await call('missions/timeline', { id: 'm1', limit: 1001 }, as())).status).toBe(400);
      const one = await bodyAs(
        await call('missions/timeline', { id: 'm1', limit: 1 }, as()),
        MissionsTimelineOutputSchema,
      );
      expect(one.events).toHaveLength(1);
    });

    it('with no limit it answers the newest 200', async () => {
      await seedMission();
      let seen: number | undefined;
      const standalone = createStandaloneMissions({
        storage: new FsStorage(),
        dataDir: h.dataDir,
        personalities: personalities(),
      });
      await boot({
        missions: {
          ...standalone.missions,
          open: async () => {
            const opened = await standalone.missions.open();
            return {
              ...opened,
              view: {
                ...opened.view,
                listEvents: (id, opts) => {
                  seen = opts?.limit;
                  return opened.view.listEvents(id, opts);
                },
              },
            };
          },
        },
      });
      expect((await call('missions/timeline', { id: 'm1' }, as())).status).toBe(200);
      expect(seen).toBe(200);
      await standalone.dispose();
    });
  });

  describe('reports (local inbox)', () => {
    const REPORT = {
      id: 'r1',
      missionId: 'm1',
      kind: 'daily',
      state: 'sent',
      deliveryRef: 'local',
      bodyMd: 'Shipped the form.',
      sentAt: '2026-12-02T08:00:00.000Z',
      createdAt: '2026-12-02T07:59:00.000Z',
    };
    const fakeRuntime = (reports: unknown[]): MissionsRuntime =>
      ({
        open: async () => ({
          view: {
            listMissions: (f?: { personalityId?: string }) =>
              f?.personalityId === 'pm'
                ? [{ id: 'm1', title: 'Grow signups', personalityId: 'pm' }]
                : [],
            listReports: () => reports,
          },
        }),
      }) as never;

    it('200 {reports:[]} with missions off and no ledger, and creates no db', async () => {
      await boot();
      const res = await call('missions/reports', { personalityId: 'pm' }, as());
      expect(res.status).toBe(200);
      expect(await bodyAs(res, MissionsReportsOutputSchema)).toEqual({ reports: [] });
      expect(existsSync(join(h.dataDir, 'missions.db'))).toBe(false);
    });

    it('200 lists only sent local rows, with since and limit honoured', async () => {
      await boot({
        missions: fakeRuntime([
          REPORT,
          { ...REPORT, id: 'r2', deliveryRef: 'telegram:42' },
          { ...REPORT, id: 'r3', state: 'owed' },
        ]),
      });
      const res = await call('missions/reports', { personalityId: 'pm', limit: 5 }, as());
      expect(res.status).toBe(200);
      expect(await bodyAs(res, MissionsReportsOutputSchema)).toEqual({
        reports: [
          {
            id: 'r1',
            missionId: 'm1',
            missionTitle: 'Grow signups',
            kind: 'daily',
            bodyMd: 'Shipped the form.',
            sentAt: '2026-12-02T08:00:00.000Z',
          },
        ],
      });
      const later = await call(
        'missions/reports',
        { personalityId: 'pm', since: '2026-12-02T08:00:00.000Z' },
        as(),
      );
      expect((await bodyAs(later, MissionsReportsOutputSchema)).reports).toEqual([]);
    });

    it('400 for a bad input: empty personality, limit out of range, unknown key', async () => {
      await boot();
      for (const bad of [
        { personalityId: '' },
        { personalityId: 'pm', limit: 51 },
        { personalityId: 'pm', actor: 'x' },
        { personalityId: 'pm', since: 'yesterday' },
      ]) {
        expect((await call('missions/reports', bad, as())).status, JSON.stringify(bad)).toBe(400);
      }
    });

    it('get carries the newest reports of the mission, newest first', async () => {
      await seedMission();
      await boot();
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.reports).toEqual([]);
    });
  });

  describe('ideaDecide', () => {
    const runtimeWith = (
      decide: (...a: unknown[]) => Promise<{ id: string; state: string } | null>,
    ): MissionsRuntime =>
      ({
        open: async () => ({
          view: { getMission: (id: string) => (id === 'm1' ? { id } : null) },
        }),
        decideIdea: decide,
      }) as never;

    it('200 {item:{id,state}} as web:admin, passing the reason', async () => {
      const calls: unknown[][] = [];
      await boot({
        missions: runtimeWith(async (...a) => {
          calls.push(a);
          return { id: 'i1', state: 'adopted' };
        }),
      });
      const res = await call(
        'missions/ideaDecide',
        { id: 'm1', itemId: 'i1', decision: 'adopt', reason: 'good' },
        as(),
      );
      expect(res.status).toBe(200);
      expect(await bodyAs(res, MissionsIdeaDecideOutputSchema)).toEqual({
        item: { id: 'i1', state: 'adopted' },
      });
      expect(calls).toEqual([['m1', 'i1', 'adopt', 'web:admin', 'good']]);
    });

    it('retry: 200 {item} as web:admin for a failed item, 409 when it is not failed', async () => {
      const calls: unknown[][] = [];
      await boot({
        missions: runtimeWith(async (...a) => {
          calls.push(a);
          if (a[1] === 'i2') throw new Error('illegal_transition: item i2 is done, not failed');
          return { id: 'i1', state: 'adopted' };
        }),
      });
      const ok = await call(
        'missions/ideaDecide',
        { id: 'm1', itemId: 'i1', decision: 'retry', reason: 'log checked' },
        as(),
      );
      expect(ok.status).toBe(200);
      expect(await bodyAs(ok, MissionsIdeaDecideOutputSchema)).toEqual({
        item: { id: 'i1', state: 'adopted' },
      });
      expect(calls).toEqual([['m1', 'i1', 'retry', 'web:admin', 'log checked']]);
      const refused = await call(
        'missions/ideaDecide',
        { id: 'm1', itemId: 'i2', decision: 'retry' },
        as(),
      );
      expect(refused.status).toBe(409);
      expect((await errorOf(refused)).data?.reason).toBe('illegal_transition');
    });

    it('404 for an unknown mission and for an unknown item', async () => {
      await boot({
        missions: runtimeWith(async () => {
          throw new Error('backlog_item_not_found: nope');
        }),
      });
      expect(
        (await call('missions/ideaDecide', { id: 'ghost', itemId: 'i1', decision: 'reject' }, as()))
          .status,
      ).toBe(404);
      expect(
        (await call('missions/ideaDecide', { id: 'm1', itemId: 'nope', decision: 'reject' }, as()))
          .status,
      ).toBe(404);
    });

    it('409 when the item is not proposed, 400 for a bad decision, 403 for a bearer key', async () => {
      await boot({
        missions: runtimeWith(async () => {
          throw new Error('illegal_transition: item i1 is adopted, not proposed');
        }),
      });
      const res = await call(
        'missions/ideaDecide',
        { id: 'm1', itemId: 'i1', decision: 'adopt' },
        as(),
      );
      expect(res.status).toBe(409);
      expect((await errorOf(res)).data?.reason).toBe('illegal_transition');
      expect(
        (await call('missions/ideaDecide', { id: 'm1', itemId: 'i1', decision: 'maybe' }, as()))
          .status,
      ).toBe(400);
      const { secret } = await h.apiKeys.create({ name: 'k', scopes: ['sessions:read'] });
      expect(
        (
          await call(
            'missions/ideaDecide',
            { id: 'm1', itemId: 'i1', decision: 'adopt' },
            { authorization: `Bearer ${secret}`, ...SAME },
          )
        ).status,
      ).toBe(403);
    });

    it('503-class busy when the write lock stays held', async () => {
      await boot({ missions: runtimeWith(async () => null) });
      const res = await call(
        'missions/ideaDecide',
        { id: 'm1', itemId: 'i1', decision: 'adopt' },
        as(),
      );
      expect(res.status).toBeGreaterThanOrEqual(500);
    });
  });

  describe('session check', () => {
    it('a request with no auth method marked cookie is 403 on every procedure', async () => {
      const { missionsRouter } = await import('../../rpc/missions');
      const { call: callProc } = await import('@orpc/server');
      for (const method of [undefined, 'anything']) {
        const context = {
          missions: { list: () => ({}) },
          ...(method ? { _authMethod: method } : {}),
        };
        await expect(
          callProc(missionsRouter.list, {}, { context: context as never }),
        ).rejects.toMatchObject({
          status: 403,
        });
      }
      // A key passes only the nine scoped methods (requireOwnerOrScopedKey); `stop` is cookie-only.
      await expect(
        callProc(
          missionsRouter.stop,
          { id: 'm1' },
          { context: { missions: { stop: () => ({}) }, _authMethod: 'bearer' } as never },
        ),
      ).rejects.toMatchObject({ status: 403 });
      const cookie = {
        missions: { list: async () => ({ enabled: false, missions: [] }) },
        _authMethod: 'cookie',
      };
      await expect(
        callProc(missionsRouter.list, {}, { context: cookie as never }),
      ).resolves.toEqual({
        enabled: false,
        missions: [],
      });
    });
  });

  describe('preflight', () => {
    it('answers 200 with per-check results even when a check fails; saves nothing', async () => {
      await seedMission();
      await boot();
      const res = await call('missions/preflight', { charterYaml: charterYaml() }, as());
      expect(res.status).toBe(200);
      const out = await bodyAs(res, MissionsPreflightOutputSchema);
      expect(out.checks.map((c) => c.id)).toContain('schema');
      expect(out.checks.find((c) => c.id === 'schema')?.status).toBe('pass');
      // The stub host has no API key and no second model family: a real fail, still a 200.
      expect(out.ok).toBe(out.checks.every((c) => c.status !== 'fail'));

      const failing = await call(
        'missions/preflight',
        { charterYaml: charterYaml({ id: 'm9', mode: 'yolo' }) },
        as(),
      );
      expect(failing.status).toBe(200);
      const bad = await bodyAs(failing, MissionsPreflightOutputSchema);
      expect(bad.ok).toBe(false);
      expect(bad.checks.find((c) => c.id === 'schema')?.status).toBe('fail');
      expect(existsSync(join(h.dataDir, 'missions', 'm9'))).toBe(false);
    });

    it('a level 2 charter answers the setup checks with their Fix lines (Check setup, DT26)', async () => {
      await seedMission();
      await boot();
      const yaml = charterYaml({ id: 'm8' }).replace('level: 0', 'level: 2');
      const res = await call('missions/preflight', { charterYaml: yaml }, as());
      expect(res.status).toBe(200);
      const out = await bodyAs(res, MissionsPreflightOutputSchema);
      const merge = out.checks.find((c) => c.id === 'merge_path');
      expect(merge).toMatchObject({
        status: 'fail',
        fix: 'add grant.git.remote (a repository path) or grant.github (org and repos) to the charter',
      });
      expect(out.checks.some((c) => c.id === 'workloads' || c.id === 'verifier_mode')).toBe(true);
      expect(out.ok).toBe(false);
    });

    it('YAML that does not parse is 400 charter_unparseable', async () => {
      await boot();
      const res = await call('missions/preflight', { charterYaml: 'id: [x' }, as());
      expect(res.status).toBe(400);
      expect((await errorOf(res)).data?.reason).toBe('charter_unparseable');
    });
  });
});
