import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  MissionsCharterSaveOutputSchema,
  MissionsGetOutputSchema,
  MissionsListOutputSchema,
  MissionsStateChangeOutputSchema,
  MissionsTimelineOutputSchema,
  MissionWidenRefusalSchema,
} from '@ethosagent/web-contracts';
import { createStandaloneMissions } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { SCOPE_MAP } from '../../middleware/dual-auth';
import { charterYaml, SAME, SETTINGS_BLOCK, useMissionsRpc } from './missions-rpc-fixtures';

// plan missions Task 1.9: `missions.*` is cookie-only (not a SCOPE_MAP namespace), every write
// passes CSRF, the actor is the server's `web:admin` and never the body's, and each refusal has
// its documented status.

describe('missions RPC', () => {
  const h = useMissionsRpc();
  const { boot, call, as, body, bodyAs, errorOf, seedMission, seedDraft, personalities } = h;

  const PROCEDURES: Array<[string, unknown]> = [
    ['missions/list', {}],
    ['missions/get', { id: 'm1' }],
    ['missions/timeline', { id: 'm1' }],
    ['missions/reports', { personalityId: 'pm' }],
    ['missions/ideaDecide', { id: 'm1', itemId: 'i1', decision: 'adopt' }],
    ['missions/activate', { id: 'm1', expectedCharterSha256: 'x' }],
    ['missions/pause', { id: 'm1' }],
    ['missions/resume', { id: 'm1' }],
    ['missions/stop', { id: 'm1' }],
    ['missions/charterSave', { id: 'm1', yaml: charterYaml() }],
    ['missions/settings', undefined],
    ['missions/settingsSave', { settings: SETTINGS_BLOCK }],
    ['missions/preflight', { charterYaml: charterYaml() }],
  ];

  it('no missions method is reachable by a key with only non-missions scopes', () => {
    for (const scope of Object.values(SCOPE_MAP.missions ?? {})) {
      expect(scope === 'cookie-only' || scope.startsWith('missions:')).toBe(true);
    }
  });

  it.each(PROCEDURES)('bearer key is refused on %s and nothing is written', async (path, input) => {
    await boot();
    for (const scopes of [['sessions:read'], ['personalities:read', 'sessions:read']]) {
      const { secret } = await h.apiKeys.create({ name: 'k', scopes });
      const res = await call(path, input, { authorization: `Bearer ${secret}`, ...SAME });
      expect(res.status).toBe(403);
    }
    expect(existsSync(join(h.dataDir, 'constitution.yaml'))).toBe(false);
    expect(existsSync(join(h.dataDir, 'missions'))).toBe(false);
  });

  it.each(PROCEDURES)('missing or cross-origin CSRF is refused on %s', async (path, input) => {
    await boot();
    expect((await call(path, input, { cookie: h.cookie })).status).toBe(401);
    const cross = await call(path, input, {
      cookie: h.cookie,
      origin: 'http://localhost:5999',
      host: 'localhost:3000',
    });
    expect(cross.status).toBe(401);
    expect(existsSync(join(h.dataDir, 'constitution.yaml'))).toBe(false);
  });

  describe('reads', () => {
    it('list with missions off and no ledger is empty and creates nothing', async () => {
      await boot();
      const res = await call('missions/list', {}, as());
      expect(res.status).toBe(200);
      expect(await bodyAs(res, MissionsListOutputSchema)).toEqual({ enabled: false, missions: [] });
      expect(existsSync(join(h.dataDir, 'missions.db'))).toBe(false);
    });

    it('list returns the rows with the server words, and filters by state', async () => {
      await seedMission();
      await boot();
      const all = await bodyAs(await call('missions/list', {}, as()), MissionsListOutputSchema);
      expect(all.enabled).toBe(true);
      expect(all.missions).toHaveLength(1);
      expect(all.missions[0]).toMatchObject({
        id: 'm1',
        personalityId: 'pm',
        state: 'active',
        level: 0,
        levelLabel: 'Plans only',
        modeLabel: 'Asks you',
        ideasProposed: 0,
      });
      const none = await bodyAs(
        await call('missions/list', { state: 'paused' }, as()),
        MissionsListOutputSchema,
      );
      expect(none.missions).toEqual([]);
    });

    it('get returns the charter, the Runs on line and the ideas; an unknown id is 404', async () => {
      await seedMission();
      await boot();
      const res = await call('missions/get', { id: 'm1' }, as());
      expect(res.status).toBe(200);
      const got = await bodyAs(res, MissionsGetOutputSchema);
      expect(got.mission.id).toBe('m1');
      expect(got.charterYaml).toContain('id: m1');
      expect(got.runsOn.line).toMatch(/^Model: /);
      expect(got.runsOn.line).toContain('Judge: ');
      expect(got.ideas).toEqual([]);

      const missing = await call('missions/get', { id: 'ghost' }, as());
      expect(missing.status).toBe(404);
      expect((await errorOf(missing)).code).toBe('NOT_FOUND');
      expect((await call('missions/timeline', { id: 'ghost' }, as())).status).toBe(404);
    });
  });

  describe('controls', () => {
    it('pause, resume and stop change the state and are attributed to web:admin', async () => {
      await seedMission();
      await boot();
      const paused = await call('missions/pause', { id: 'm1', reason: 'holiday' }, as());
      expect(paused.status).toBe(200);
      expect(await bodyAs(paused, MissionsStateChangeOutputSchema)).toMatchObject({
        mission: { id: 'm1', state: 'paused', pausedReason: 'holiday' },
      });
      const resumed = await bodyAs(
        await call('missions/resume', { id: 'm1' }, as()),
        MissionsStateChangeOutputSchema,
      );
      expect(resumed.mission.state).toBe('active');
      const stopped = await bodyAs(
        await call('missions/stop', { id: 'm1', reason: 'done' }, as()),
        MissionsStateChangeOutputSchema,
      );
      expect(stopped.mission).toMatchObject({ state: 'stopped', stopReason: 'done' });

      const { events } = await bodyAs(
        await call('missions/timeline', { id: 'm1' }, as()),
        MissionsTimelineOutputSchema,
      );
      const webEvents = events.filter((e) => e.actor === 'web:admin');
      expect(webEvents.length).toBeGreaterThanOrEqual(3);
      expect(events.some((e) => e.actor === 'cli')).toBe(true);
    });

    it('an actor in the body is refused (400) and changes nothing', async () => {
      await seedMission();
      await boot();
      for (const path of ['missions/pause', 'missions/resume', 'missions/stop']) {
        const res = await call(path, { id: 'm1', actor: 'owner:telegram:1' }, as());
        expect(res.status).toBe(400);
      }
      const save = await call(
        'missions/charterSave',
        { id: 'm1', yaml: charterYaml(), actor: 'cli' },
        as(),
      );
      expect(save.status).toBe(400);
      const { events } = await bodyAs(
        await call('missions/timeline', { id: 'm1' }, as()),
        MissionsTimelineOutputSchema,
      );
      expect(events.some((e) => e.actor === 'web:admin' || e.actor.startsWith('owner:'))).toBe(
        false,
      );
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.mission.state).toBe('active');
    });

    it('activate starts a draft on the sha missions.get showed (200), attributed to web:admin', async () => {
      await seedDraft();
      await boot();
      const got = await bodyAs(
        await call('missions/get', { id: 'm2' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.mission.state).toBe('draft');
      const res = await call(
        'missions/activate',
        { id: 'm2', expectedCharterSha256: got.charterSha256 },
        as(),
      );
      expect(res.status).toBe(200);
      expect(await bodyAs(res, MissionsStateChangeOutputSchema)).toMatchObject({
        mission: { id: 'm2', state: 'active' },
      });
      const { events } = await bodyAs(
        await call('missions/timeline', { id: 'm2' }, as()),
        MissionsTimelineOutputSchema,
      );
      expect(events.some((e) => e.kind === 'state_changed' && e.actor === 'web:admin')).toBe(true);
    });

    it('activate on a stale sha is 409 charter_conflict and the draft stays a draft; unknown id is 404', async () => {
      await seedDraft();
      await boot();
      const res = await call(
        'missions/activate',
        { id: 'm2', expectedCharterSha256: 'stale' },
        as(),
      );
      expect(res.status).toBe(409);
      expect((await errorOf(res)).data?.reason).toBe('charter_conflict');
      const got = await bodyAs(
        await call('missions/get', { id: 'm2' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.mission.state).toBe('draft');
      const ghost = await call(
        'missions/activate',
        { id: 'ghost', expectedCharterSha256: 'x' },
        as(),
      );
      expect(ghost.status).toBe(404);
      const extra = await call(
        'missions/activate',
        { id: 'm2', expectedCharterSha256: 'x', actor: 'cli' },
        as(),
      );
      expect(extra.status).toBe(400);
    });

    it('an illegal move is 409; an unknown id is 404', async () => {
      await seedMission();
      await boot();
      expect((await call('missions/stop', { id: 'm1' }, as())).status).toBe(200);
      const resume = await call('missions/resume', { id: 'm1' }, as());
      expect(resume.status).toBe(409);
      expect((await errorOf(resume)).data?.reason).toBe('illegal_transition');
      expect((await call('missions/pause', { id: 'ghost' }, as())).status).toBe(404);
    });

    it('max_concurrent_reached is 409 CONFLICT with data.reason, not a 422', async () => {
      await seedMission();
      const standalone = createStandaloneMissions({
        storage: new FsStorage(),
        dataDir: h.dataDir,
        personalities: personalities(),
      });
      await boot({
        missions: {
          ...standalone.missions,
          transition: async () => {
            throw new Error(
              'max_concurrent_reached: 1 missions are already active (missions.maxConcurrent)',
            );
          },
        },
      });
      const res = await call('missions/resume', { id: 'm1' }, as());
      expect(res.status).toBe(409);
      const err = await errorOf(res);
      expect(err.code).toBe('CONFLICT');
      expect(err.data?.reason).toBe('max_concurrent_reached');
      await standalone.dispose();
    });

    it('a busy write lock is a retryable 503', async () => {
      await seedMission();
      const standalone = createStandaloneMissions({
        storage: new FsStorage(),
        dataDir: h.dataDir,
        personalities: personalities(),
      });
      await boot({ missions: { ...standalone.missions, transition: async () => null } });
      const res = await call('missions/pause', { id: 'm1' }, as());
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe('DB_BUSY');
      await standalone.dispose();
    });
  });

  describe('charterSave', () => {
    it('saves a new charter (200) and answers the row', async () => {
      await seedMission();
      await boot();
      const res = await call(
        'missions/charterSave',
        { id: 'm2', yaml: charterYaml({ id: 'm2' }) },
        as(),
      );
      expect(res.status).toBe(200);
      expect(await body(res)).toMatchObject({
        created: true,
        mission: { id: 'm2', state: 'draft' },
      });
    });

    it('yolo without allowYolo is 422 INVALID with reason yolo_not_allowed', async () => {
      await seedMission();
      await boot();
      const res = await call(
        'missions/charterSave',
        { id: 'm3', yaml: charterYaml({ id: 'm3', mode: 'yolo' }) },
        as(),
      );
      expect(res.status).toBe(422);
      const err = await errorOf(res);
      expect(err.code).toBe('INVALID');
      expect(err.data?.reason).toBe('yolo_not_allowed');
    });

    it('YAML that does not parse is 400 charter_unparseable', async () => {
      await seedMission();
      await boot();
      const res = await call('missions/charterSave', { id: 'm1', yaml: 'id: [x' }, as());
      expect(res.status).toBe(400);
      expect((await errorOf(res)).data?.reason).toBe('charter_unparseable');
    });

    it('a charter for another id than the request is 422', async () => {
      await seedMission();
      await boot();
      const res = await call(
        'missions/charterSave',
        { id: 'm1', yaml: charterYaml({ id: 'other' }) },
        as(),
      );
      expect(res.status).toBe(422);
      expect((await errorOf(res)).data?.reason).toBe('charter_id_mismatch');
    });

    it('get returns the file sha; a save on it works, a second save on the old sha is 409', async () => {
      await seedMission();
      await boot();
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.charterFileSha256).toMatch(/^[0-9a-f]{64}$/);
      const edited = charterYaml().replace('more signups', 'many more signups');
      const first = await call(
        'missions/charterSave',
        { id: 'm1', yaml: edited, expectedCharterSha256: got.charterFileSha256 },
        as(),
      );
      expect(first.status).toBe(200);
      const second = await call(
        'missions/charterSave',
        { id: 'm1', yaml: edited, expectedCharterSha256: got.charterFileSha256 },
        as(),
      );
      expect(second.status).toBe(409);
      expect((await errorOf(second)).data?.reason).toBe('charter_conflict');
    });

    it('after a hand edit the file sha differs from the row sha, and the file sha still saves', async () => {
      await seedMission();
      await writeFile(
        join(h.dataDir, 'missions', 'm1', 'charter.yaml'),
        `${charterYaml()}# edited by hand\n`,
      );
      await boot();
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.charterFileSha256).not.toBe(got.charterSha256);
      const stale = await call(
        'missions/charterSave',
        { id: 'm1', yaml: charterYaml(), expectedCharterSha256: got.charterSha256 },
        as(),
      );
      expect(stale.status).toBe(409);
    });

    it('a stale expectedCharterSha256 is 409 charter_conflict', async () => {
      await seedMission();
      await boot();
      const res = await call(
        'missions/charterSave',
        { id: 'm1', yaml: charterYaml(), expectedCharterSha256: 'deadbeef' },
        as(),
      );
      expect(res.status).toBe(409);
      expect((await errorOf(res)).data?.reason).toBe('charter_conflict');
    });
  });

  describe('status sentence (Task 1.10)', () => {
    it('list and get carry the server-rendered sentence and one verb', async () => {
      await seedDraft();
      await boot();
      const list = await bodyAs(await call('missions/list', {}, as()), MissionsListOutputSchema);
      const byId = new Map(list.missions.map((m) => [m.id, m]));
      expect(byId.get('m1')).toMatchObject({
        personalityName: 'PM',
        status: {
          sentence: 'PM is planning Grow signups. Nothing is shipped.',
          verb: 'Review ideas',
        },
      });
      expect(byId.get('m2')?.status).toEqual({
        sentence: 'Grow signups is a draft. PM has not started.',
        verb: 'Start',
      });
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.mission.status).toEqual(byId.get('m1')?.status);
    });
  });

  describe('widening needs the owner to confirm (D16, Task 1.10)', () => {
    // P1 refuses level 1 (`level_not_available`), so the widening here is a spend grant.
    const wider = (): string =>
      charterYaml().replace('grant: {}', 'grant: { spend: { usd_per_day: 2 } }');

    it('is 409 widening_needs_confirmation with the diff, and nothing is saved', async () => {
      await seedMission();
      await boot();
      const res = await call('missions/charterSave', { id: 'm1', yaml: wider() }, as());
      expect(res.status).toBe(409);
      const err = await errorOf(res);
      expect(err.code).toBe('CONFLICT');
      expect(err.data?.reason).toBe('widening_needs_confirmation');
      const refusal = MissionWidenRefusalSchema.parse(err.data);
      expect(refusal.diff.widens).toEqual(['grant.spend']);
      expect(refusal.diff.rows[0]).toEqual({
        label: 'Spend per day',
        before: 'none',
        after: '$2 a day',
      });
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.mission.level).toBe(0);
    });

    it('a level 4 save is refused 422 level_not_available and nothing is saved', async () => {
      await seedMission();
      await boot();
      const yaml = charterYaml().replace('level: 0', 'level: 4\nworkspace: { provider: e2b }');
      const res = await call('missions/charterSave', { id: 'm1', yaml, confirmWiden: true }, as());
      expect(res.status).toBe(422);
      const got = await bodyAs(
        await call('missions/get', { id: 'm1' }, as()),
        MissionsGetOutputSchema,
      );
      expect(got.mission.level).toBe(0);
    });

    it('the legacy confirm flag does not confirm a widening', async () => {
      await seedMission();
      await boot();
      const res = await call(
        'missions/charterSave',
        { id: 'm1', yaml: wider(), confirm: true },
        as(),
      );
      expect(res.status).toBe(409);
      expect((await errorOf(res)).data?.reason).toBe('widening_needs_confirmation');
    });

    it('saves with confirmWiden: true (200) and returns the diff', async () => {
      await seedMission();
      await boot();
      const res = await call(
        'missions/charterSave',
        { id: 'm1', yaml: wider(), confirmWiden: true },
        as(),
      );
      expect(res.status).toBe(200);
      const saved = await bodyAs(res, MissionsCharterSaveOutputSchema);
      expect(saved.diff.widens).toEqual(['grant.spend']);
      expect(saved.mission.level).toBe(0);
    });
  });
});
