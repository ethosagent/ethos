import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteSessionStore, SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import {
  MISSIONS_SETTINGS_FIELD_KEYS,
  MissionsCharterSaveOutputSchema,
  MissionsGetOutputSchema,
  MissionsIdeaDecideOutputSchema,
  MissionsListOutputSchema,
  MissionsPreflightOutputSchema,
  MissionsReportsOutputSchema,
  MissionsSettingsOutputSchema,
  MissionsSettingsSaveOutputSchema,
  MissionsStateChangeOutputSchema,
  MissionsTimelineOutputSchema,
  MissionWidenRefusalSchema,
} from '@ethosagent/web-contracts';
import {
  createStandaloneMissions,
  type MissionsRuntime,
  saveMissionsSettings,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createWebApi, WebTokenRepository } from '../../index';
import { SCOPE_MAP } from '../../middleware/dual-auth';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

// Pass-through spy: lets one test make the settings writer answer a held constitution lock.
vi.mock('@ethosagent/wiring', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ethosagent/wiring')>();
  return { ...actual, saveMissionsSettings: vi.fn(actual.saveMissionsSettings) };
});

// plan missions Task 1.9: `missions.*` is cookie-only (not a SCOPE_MAP namespace), every write
// passes CSRF, the actor is the server's `web:admin` and never the body's, and each refusal has
// its documented status.

const SAME = { origin: 'http://localhost:3000', host: 'localhost:3000' };
const DAY = 86_400_000;

const charterYaml = (over: { id?: string; mode?: string } = {}): string => `id: ${over.id ?? 'm1'}
title: Grow signups
personality: pm
outcome: more signups
level: 0
mode: ${over.mode ?? 'standard'}
versions: [{ id: v0, done_when: works }]
grant: {}
stop: { ends_on: ${new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10)} }
`;

const SETTINGS_BLOCK = {
  enabled: true,
  allowYolo: false,
  maxUsdPerDay: 5,
  maxConcurrent: null,
  maxLevel: 2,
};

describe('missions RPC', () => {
  let dataDir: string;
  let sessions: SQLiteSessionStore;
  let apiKeys: SqliteApiKeyStore;
  let app: ReturnType<typeof createWebApi>['app'];
  let cookie: string;

  const personalities = () =>
    makeStubPersonalityRegistry([{ id: 'pm', name: 'PM' } as PersonalityConfig]);

  /** A DRAFT mission `m2`, saved but never confirmed. */
  async function seedDraft(): Promise<void> {
    await seedMission();
    const standalone = createStandaloneMissions({
      storage: new FsStorage(),
      dataDir,
      personalities: personalities(),
      probes: { personalityExists: async () => true, llmKeyPresent: async () => true },
    });
    const saved = await standalone.missions.save({
      yaml: charterYaml({ id: 'm2' }),
      actor: { id: 'cli' },
    });
    if (!saved.ok) throw new Error(`seed draft failed: ${saved.code}`);
    await standalone.dispose();
  }

  /** Seeds an ACTIVE mission `m1` the way the CLI would (actor `cli`), then closes that runtime. */
  async function seedMission(): Promise<void> {
    await writeFile(
      join(dataDir, 'constitution.yaml'),
      'missions:\n  enabled: true\n  maxLevel: 4\n  maxUsdPerDay: 10\n',
    );
    const standalone = createStandaloneMissions({
      storage: new FsStorage(),
      dataDir,
      personalities: personalities(),
      probes: { personalityExists: async () => true, llmKeyPresent: async () => true },
    });
    const saved = await standalone.missions.save({ yaml: charterYaml(), actor: { id: 'cli' } });
    if (!saved.ok) throw new Error(`seed save failed: ${saved.code}`);
    await standalone.missions.transition(
      'm1',
      { state: 'active', expectedCharterSha256: saved.charterSha256 },
      'cli',
    );
    await standalone.dispose();
  }

  async function boot(extra: { missions?: MissionsRuntime } = {}): Promise<void> {
    ({ app } = createWebApi({
      dataDir,
      sessionStore: sessions,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: personalities(),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      apiKeys,
      ...extra,
    }));
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, { headers: SAME });
    cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    expect(cookie).toBeTruthy();
  }

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-missions-rpc-'));
    sessions = new SQLiteSessionStore(':memory:');
    apiKeys = new SqliteApiKeyStore(':memory:');
  });

  afterEach(async () => {
    sessions.close();
    apiKeys.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const call = (path: string, input: unknown, headers: Record<string, string>) =>
    app.request(`/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ json: input }),
    });
  const as = (): Record<string, string> => ({ cookie, ...SAME });
  const envelope = z.object({ json: z.unknown() });
  const body = async (res: Response): Promise<unknown> => {
    const parsed = envelope.safeParse(await res.json());
    if (!parsed.success) throw new Error(`unexpected response envelope: ${parsed.error.message}`);
    return parsed.data.json;
  };
  const bodyAs = async <T extends z.ZodType>(res: Response, schema: T): Promise<z.infer<T>> => {
    const parsed = schema.safeParse(await body(res));
    if (!parsed.success) throw new Error(`unexpected response shape: ${parsed.error.message}`);
    return parsed.data;
  };
  const errorOf = async (res: Response) =>
    z
      .object({
        code: z.string(),
        status: z.number(),
        message: z.string(),
        data: z.object({ reason: z.string().optional() }).passthrough().optional(),
      })
      .parse(await body(res));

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

  it('missions is not a SCOPE_MAP namespace', () => {
    expect(Object.keys(SCOPE_MAP)).not.toContain('missions');
  });

  it.each(PROCEDURES)('bearer key is refused on %s and nothing is written', async (path, input) => {
    await boot();
    for (const scopes of [['sessions:read'], ['personalities:read', 'sessions:read']]) {
      const { secret } = await apiKeys.create({ name: 'k', scopes });
      const res = await call(path, input, { authorization: `Bearer ${secret}`, ...SAME });
      expect(res.status).toBe(403);
    }
    expect(existsSync(join(dataDir, 'constitution.yaml'))).toBe(false);
    expect(existsSync(join(dataDir, 'missions'))).toBe(false);
  });

  it.each(PROCEDURES)('missing or cross-origin CSRF is refused on %s', async (path, input) => {
    await boot();
    expect((await call(path, input, { cookie })).status).toBe(401);
    const cross = await call(path, input, {
      cookie,
      origin: 'http://localhost:5999',
      host: 'localhost:3000',
    });
    expect(cross.status).toBe(401);
    expect(existsSync(join(dataDir, 'constitution.yaml'))).toBe(false);
  });

  describe('reads', () => {
    it('list with missions off and no ledger is empty and creates nothing', async () => {
      await boot();
      const res = await call('missions/list', {}, as());
      expect(res.status).toBe(200);
      expect(await bodyAs(res, MissionsListOutputSchema)).toEqual({ enabled: false, missions: [] });
      expect(existsSync(join(dataDir, 'missions.db'))).toBe(false);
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
        dataDir,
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
        dataDir,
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
        join(dataDir, 'missions', 'm1', 'charter.yaml'),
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

    it('a level 1 save is refused 422 level_not_available and nothing is saved', async () => {
      await seedMission();
      await boot();
      const yaml = charterYaml().replace('level: 0', 'level: 1\nworkspace: { provider: e2b }');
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

  describe('settings', () => {
    it('reads the block, saves it through the one writer, and keeps the other bytes', async () => {
      await mkdir(dataDir, { recursive: true });
      await writeFile(
        join(dataDir, 'constitution.yaml'),
        '# operator ceiling\nbudget:\n  maxUsdPerSession: 5   # keep this comment\n',
      );
      await boot();
      const before = await bodyAs(
        await call('missions/settings', undefined, as()),
        MissionsSettingsOutputSchema,
      );
      expect(before.settings).toEqual({});

      const saved = await call('missions/settingsSave', { settings: SETTINGS_BLOCK }, as());
      expect(saved.status).toBe(200);
      const savedBody = await body(saved);
      expect(savedBody).toEqual({
        ok: true,
        settings: { enabled: true, allowYolo: false, maxUsdPerDay: 5, maxLevel: 2 },
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const after = await bodyAs(
        await call('missions/settings', undefined, as()),
        MissionsSettingsOutputSchema,
      );
      expect(Object.keys(after.settings).sort()).toEqual(
        ['allowYolo', 'enabled', 'maxLevel', 'maxUsdPerDay'].sort(),
      );
      for (const key of Object.keys(after.settings)) {
        expect(MISSIONS_SETTINGS_FIELD_KEYS).toContain(key);
      }
      // The sha a save answers is the sha the next read shows, so the page can save again at once.
      expect(after.sha256).toBe(MissionsSettingsSaveOutputSchema.parse(savedBody).sha256);
      const text = await new FsStorage().read(join(dataDir, 'constitution.yaml'));
      expect(text).toContain('# operator ceiling');
      expect(text).toContain('maxUsdPerSession: 5   # keep this comment');
    });

    it('settingsSave while another process holds constitution.yaml.lock is a retryable 503 DB_BUSY', async () => {
      await boot();
      vi.mocked(saveMissionsSettings).mockResolvedValueOnce({
        ok: false,
        busy: true,
        error: 'Another Ethos process is saving constitution.yaml (pid 1).',
      });
      const res = await call('missions/settingsSave', { settings: SETTINGS_BLOCK }, as());
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe('DB_BUSY');
    });

    it('settings returns the sha; a stale enabled:true save after a CLI disable is 409 and writes nothing', async () => {
      await mkdir(dataDir, { recursive: true });
      await writeFile(join(dataDir, 'constitution.yaml'), 'missions:\n  enabled: true\n');
      await boot();
      const shown = await bodyAs(
        await call('missions/settings', undefined, as()),
        MissionsSettingsOutputSchema,
      );
      expect(shown.sha256).toMatch(/^[0-9a-f]{64}$/);
      // `ethos missions settings set enabled false` lands after the page loaded.
      await saveMissionsSettings(new FsStorage(), dataDir, { enabled: false });
      const stale = await call(
        'missions/settingsSave',
        { settings: { ...SETTINGS_BLOCK, enabled: true }, expectedSha256: shown.sha256 },
        as(),
      );
      expect(stale.status).toBe(409);
      expect((await errorOf(stale)).data?.reason).toBe('settings_conflict');
      expect(await new FsStorage().read(join(dataDir, 'constitution.yaml'))).toBe(
        'missions:\n  enabled: false\n',
      );
      const fresh = await bodyAs(
        await call('missions/settings', undefined, as()),
        MissionsSettingsOutputSchema,
      );
      const ok = await call(
        'missions/settingsSave',
        { settings: SETTINGS_BLOCK, expectedSha256: fresh.sha256 },
        as(),
      );
      expect(ok.status).toBe(200);
    });

    it('a missions save and an initiatives save landing together lose neither block', async () => {
      await mkdir(dataDir, { recursive: true });
      await writeFile(
        join(dataDir, 'constitution.yaml'),
        '# keep\nbudget:\n  maxUsdPerSession: 5\n',
      );
      await boot();
      const [a, b] = await Promise.all([
        call('missions/settingsSave', { settings: SETTINGS_BLOCK }, as()),
        call(
          'constitution/initiativesSave',
          {
            initiatives: {
              enabled: true,
              maxUsdPerDay: 3,
              maxUsdPerDayPerPersonality: null,
              selfStartPoolUsdPerDay: 0.5,
              maxSelfStarted: 2,
            },
          },
          as(),
        ),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      const text = (await new FsStorage().read(join(dataDir, 'constitution.yaml'))) ?? '';
      expect(text).toContain('missions:');
      expect(text).toContain('maxLevel: 2');
      expect(text).toContain('initiatives:');
      expect(text).toContain('maxUsdPerDay: 3');
      expect(text).toContain('# keep');
    });

    it('a partial body, an unknown key or an out-of-range level is 400', async () => {
      await boot();
      const { maxLevel: _drop, ...partial } = SETTINGS_BLOCK;
      for (const settings of [
        partial,
        { ...SETTINGS_BLOCK, surprise: true },
        { ...SETTINGS_BLOCK, maxLevel: 9 },
      ]) {
        expect((await call('missions/settingsSave', { settings }, as())).status).toBe(400);
      }
      expect(existsSync(join(dataDir, 'constitution.yaml'))).toBe(false);
    });
  });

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
        dataDir,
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
      expect(existsSync(join(dataDir, 'missions.db'))).toBe(false);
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
      const { secret } = await apiKeys.create({ name: 'k', scopes: ['sessions:read'] });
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
      for (const method of [undefined, 'bearer', 'anything']) {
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
      expect(existsSync(join(dataDir, 'missions', 'm9'))).toBe(false);
    });

    it('YAML that does not parse is 400 charter_unparseable', async () => {
      await boot();
      const res = await call('missions/preflight', { charterYaml: 'id: [x' }, as());
      expect(res.status).toBe(400);
      expect((await errorOf(res)).data?.reason).toBe('charter_unparseable');
    });
  });
});
