import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersonalityRegistry, serializeLivingSoul } from '@ethosagent/personalities';
import { SQLiteSessionStore, SqliteApiKeyStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  createHarness,
  createVariantInbox,
  type Harness,
  type HarnessDeps,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createWebApi, WebTokenRepository } from '../index';
import { SCOPE_MAP } from '../middleware/dual-auth';
import { makeStubAgentLoop, makeStubMemoryBundle } from './test-helpers';

// plan 05 Task F2: `evolution.*` over the real HTTP stack and the REAL harness gate (stubbed suite,
// mutator and loops). Cookie + CSRF only; the kill switch refuses writes; status codes per the plan.

const SAME = { origin: 'http://localhost:3000', host: 'localhost:3000' };
const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });
const CONFIG_ON = 'evolution.enabled: true\nevolution.personalities: coder\n';

const suite = {
  async resolve(personalityId: string) {
    return { suiteId: 's', version: 'v1', personalityId };
  },
  async tasks(_s: unknown, split: string) {
    return split === 'train'
      ? [
          { id: 't1', split: 'train' as const, prompt: 'p' },
          { id: 't2', split: 'train' as const, prompt: 'p' },
        ]
      : [{ id: 'h1', split: 'heldout' as const, prompt: 'p' }];
  },
  async run(input: {
    suite: { suiteId: string; version: string; personalityId: string };
    split: 'train' | 'heldout';
    variant: { shadows: ReadonlyArray<{ content: string | null }> };
    taskIds?: readonly string[];
  }) {
    const better = input.variant.shadows.some((s) => (s.content ?? '').includes('Wow'));
    const ids = input.taskIds ?? (input.split === 'train' ? ['t1', 't2'] : ['h1']);
    return {
      suite: input.suite,
      split: input.split,
      scores: ids.map((taskId) => ({
        taskId,
        score: better ? 1 : 0.4,
        passed: better,
        method: 'contains',
        verified: false,
        feedback: input.split === 'train' ? 'fb' : null,
        response: 'r',
        toolCalls: [],
        costUsd: 0.01,
        error: null,
        flags: [],
      })),
      totalCostUsd: 0.01,
      stoppedBy: 'complete' as const,
    };
  },
};

/** `suite` with ten held-out tasks: the win clause needs n >= 10. */
const tenHeldoutSuite = {
  ...suite,
  async tasks(s: unknown, split: string) {
    return split === 'train'
      ? suite.tasks(s, split)
      : Array.from({ length: 10 }, (_, i) => ({
          id: `h${i}`,
          split: 'heldout' as const,
          prompt: 'p',
        }));
  },
  async run(input: Parameters<typeof suite.run>[0]) {
    const ids = Array.from({ length: 10 }, (_, i) => `h${i}`);
    return suite.run({
      ...input,
      ...(input.split === 'heldout' && !input.taskIds ? { taskIds: ids } : {}),
    });
  },
};

describe('evolution RPC', () => {
  let dataDir: string;
  let sessions: SQLiteSessionStore;
  let apiKeys: SqliteApiKeyStore;
  let app: ReturnType<typeof createWebApi>['app'];
  let cookie: string;
  const submitted: unknown[] = [];
  /** Set by a test to bind the harness to the real learning-inbox store instead of the fake. */
  let realInbox = false;
  /** A suite with ten held-out tasks, so one climb records a gate-passing win. */
  let tenHeldout = false;

  const baseDeps = (settings: HarnessDeps['settings']): Omit<HarnessDeps, 'personalityKind'> => ({
    settings,
    wiringConfig: {} as never,
    storage: new FsStorage(),
    dataDir,
    workingDir: dataDir,
    log: { info() {}, warn() {}, error() {} } as never,
    createLLM: async () => {
      throw new Error('no LLM');
    },
    inbox: realInbox
      ? createVariantInbox({ storage: new FsStorage(), dataDir })
      : {
          submit: async (s) => {
            submitted.push(s);
            return { candidateId: `c-${submitted.length}` };
          },
          list: async () => [],
        },
    overrides: {
      suite: () => (tenHeldout ? tenHeldoutSuite : suite) as never,
      mutator: {
        propose: async () => ({ kind: 'expression.rewrite', text: 'Wow great.\n', rationale: 'r' }),
      },
      loopFactory: async () => ({
        loop: {} as never,
        runOptions: { dryRun: true, temperature: 0 },
        dispose: async () => {},
      }),
      checks: { validate: async () => ({ ok: true }) },
    },
  });
  const ENABLED = {
    enabled: true,
    personalities: ['coder'],
    evalMode: 'dry' as const,
    mutatorModel: '',
    maxGenerations: 1,
    childrenPerGeneration: 1,
    smokeTasks: 5,
    maxTrainTasks: 40,
    maxCostUsdPerGeneration: 2,
    maxCostUsdPerRun: 10,
    patience: 3,
    heldout: {
      perRun: 2,
      maxQueriesPerVersion: 20,
      minDelta: 0.03,
      minVerifiedShare: 0,
      maxCostRatio: 1.25,
    },
  };

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'ethos-evolution-rpc-'));
    const dir = join(dataDir, 'personalities', 'coder');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SOUL.md'), SOUL);
    writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n');
    writeFileSync(join(dir, 'config.yaml'), 'name: Coder\nmodel: m\n');
    writeFileSync(join(dataDir, 'config.yaml'), CONFIG_ON);
    submitted.length = 0;
    realInbox = false;
    tenHeldout = false;

    sessions = new SQLiteSessionStore(':memory:');
    apiKeys = new SqliteApiKeyStore(':memory:');
    // The real registry: a restore's approve writes the Expression through `evolveExpression`.
    const registry = await createPersonalityRegistry({
      storage: new FsStorage(),
      userPersonalitiesDir: dataDir,
    });
    await registry.loadFromDirectory(join(dataDir, 'personalities'));
    ({ app } = createWebApi({
      dataDir,
      sessionStore: sessions,
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: registry,
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
      apiKeys,
      evolutionHarness: async ({ settings, personalityKind }) =>
        createHarness({ ...baseDeps({ ...ENABLED, ...settings }), personalityKind }),
    }));
    const token = await new WebTokenRepository({ dataDir, storage: new FsStorage() }).getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, { headers: SAME });
    cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    expect(cookie).toBeTruthy();
  });

  afterEach(async () => {
    sessions.close();
    apiKeys.close();
    vi.restoreAllMocks();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** A harness on the same dir, to seed the archive the RPCs read. */
  async function seed(): Promise<{ rootId: string; childId: string }> {
    const h: Harness = createHarness({
      ...baseDeps(ENABLED),
      personalityKind: async () => 'user',
    });
    const run = await h.climb('coder', { tasksPath: 'u', expectedPath: 'u', generations: 1 });
    h.close();
    return { rootId: run.rootId, childId: run.generations[0]?.childId ?? '' };
  }

  const call = (path: string, input: unknown, headers: Record<string, string>) =>
    app.request(`/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ json: input }),
    });
  const as = (): Record<string, string> => ({ cookie, ...SAME });
  const json = async (res: Response): Promise<{ json: Record<string, unknown> }> => {
    const parsed = z
      .object({ json: z.record(z.string(), z.unknown()) })
      .safeParse(await res.json());
    if (!parsed.success) throw new Error(parsed.error.message);
    return parsed.data;
  };
  const errData = async (res: Response) => {
    const parsed = z
      .object({
        json: z.object({ data: z.object({ code: z.string(), reasons: z.array(z.string()) }) }),
      })
      .safeParse(await res.json());
    if (!parsed.success) throw new Error(parsed.error.message);
    return parsed.data.json.data;
  };

  const PROCEDURES: Array<[string, unknown]> = [
    ['evolution/status', { personalityId: 'coder' }],
    ['evolution/tree', { personalityId: 'coder' }],
    ['evolution/variant', { variantId: 'abcdefgh' }],
    ['evolution/diff', { a: 'abcdefgh' }],
    ['evolution/send', { variantId: 'abcdefgh' }],
    ['evolution/restore', { variantId: 'abcdefgh', reason: 'r', clientId: 'tab-1' }],
    ['evolution/metrics', { personalityId: 'coder' }],
  ];

  it('is not a SCOPE_MAP namespace; bearer keys get 403 and a missing CSRF origin 401', async () => {
    expect(Object.keys(SCOPE_MAP)).not.toContain('evolution');
    for (const [path, input] of PROCEDURES) {
      const { secret } = await apiKeys.create({
        name: 'k',
        scopes: ['sessions:read', 'personalities:read'],
      });
      expect((await call(path, input, { authorization: `Bearer ${secret}`, ...SAME })).status).toBe(
        403,
      );
      expect((await call(path, input, { cookie })).status).toBe(401);
    }
  });

  it('status: enabled with runs and quota; 404 unknown; 409 built-in', async () => {
    await seed();
    const ok = await call('evolution/status', { personalityId: 'coder' }, as());
    expect(ok.status).toBe(200);
    const body = (await json(ok)).json;
    expect(body.enabled).toBe(true);
    expect(body.quota).toEqual({ used: 1, max: 20 });
    expect(body.runs).toHaveLength(1);
    expect((await call('evolution/status', { personalityId: 'ghost' }, as())).status).toBe(404);
    const builtin = await call('evolution/status', { personalityId: 'researcher' }, as());
    expect(builtin.status).toBe(409);
    expect((await errData(builtin)).code).toBe('built_in');
  });

  it('tree, variant, diff and metrics read the archive', async () => {
    const { rootId, childId } = await seed();
    const tree = (await json(await call('evolution/tree', { personalityId: 'coder' }, as()))).json;
    const nodes = z
      .array(z.object({ id: z.string(), children: z.array(z.string()), status: z.string() }))
      .parse(tree.nodes);
    expect(nodes.find((n) => n.id === rootId)?.children).toEqual([childId]);

    const variant = (
      await json(await call('evolution/variant', { variantId: childId.slice(0, 10) }, as()))
    ).json;
    expect(variant.admittedFor).toBe('better');
    expect(variant.row).toMatchObject({
      id: childId,
      files: ['SOUL.md', 'config.yaml', 'toolset.yaml'],
    });

    const diff = (await json(await call('evolution/diff', { a: childId }, as()))).json;
    expect(diff.files).toEqual([
      expect.objectContaining({ rel: 'SOUL.md', after: expect.stringContaining('Wow great.') }),
    ]);

    const metrics = (await json(await call('evolution/metrics', { personalityId: 'coder' }, as())))
      .json;
    expect(metrics).toMatchObject({ admissionRate: 1, rollbackRate: null, dedupeRate: null });
    expect(metrics.bestHeldout).toHaveLength(1);
    expect((await call('evolution/variant', { variantId: 'zzzzzzzz' }, as())).status).toBe(404);
    expect((await call('evolution/metrics', { personalityId: 'ghost' }, as())).status).toBe(404);
  });

  it('send without a held-out win is 409 no_heldout_win and submits nothing', async () => {
    const { rootId, childId } = await seed();
    const res = await call('evolution/send', { variantId: childId }, as());
    // minVerifiedShare 0 and a single held-out task: the gate needs n >= 10, so no win is recorded.
    expect(res.status).toBe(409);
    expect((await errData(res)).code).toBe('no_heldout_win');
    expect(submitted).toHaveLength(0);
    expect((await call('evolution/send', { variantId: rootId }, as())).status).toBe(409);
  });

  it('restore of the live root is 409 already_live and never approves', async () => {
    const { rootId } = await seed();
    const res = await call(
      'evolution/restore',
      { variantId: rootId, reason: 'back', clientId: 'tab-1' },
      as(),
    );
    expect(res.status).toBe(409);
    expect((await errData(res)).code).toBe('already_live');
    expect(submitted).toHaveLength(0);
  });

  it('send resolves the suite from the run that recorded the win (a CLI run with custom --tasks)', async () => {
    tenHeldout = true;
    realInbox = true;
    writeFileSync(
      join(dataDir, 'config.yaml'),
      `${CONFIG_ON}evolution.heldout.minVerifiedShare: 0\n`,
    );
    const h = createHarness({ ...baseDeps(ENABLED), personalityKind: async () => 'user' });
    const run = await h.climb('coder', {
      tasksPath: join(dataDir, 'my-tasks.jsonl'),
      expectedPath: join(dataDir, 'my-expected.jsonl'),
      generations: 1,
    });
    h.close();
    const childId = run.generations[0]?.childId ?? '';
    const res = await call('evolution/send', { variantId: childId }, as());
    if (res.status !== 200) console.log(await res.clone().text());
    expect(res.status).toBe(200);
    expect((await json(res)).json.candidateId).toEqual(expect.any(String));
  });

  it('restore through the real inbox: submits as web, approves with the override reason, restores the files', async () => {
    realInbox = true;
    const { rootId, childId } = await seed();
    const h = createHarness({ ...baseDeps(ENABLED), personalityKind: async () => 'user' });
    const childSoul = (await h.diff(childId)).files[0]?.after ?? '';
    h.close();
    writeFileSync(join(dataDir, 'personalities', 'coder', 'SOUL.md'), childSoul);
    const res = await call(
      'evolution/restore',
      { variantId: rootId, reason: 'regressed', clientId: 'tab-7' },
      as(),
    );
    if (res.status !== 200) console.log(await res.clone().text());
    expect(res.status).toBe(200);
    const body = (await json(res)).json;
    expect(body.approved).toBe(true);
    const live = readFileSync(join(dataDir, 'personalities', 'coder', 'SOUL.md'), 'utf8');
    expect(live).toContain('Be brief.');
    expect(live).not.toContain('Wow');
    const audit = readFileSync(join(dataDir, 'learning', 'audit.jsonl'), 'utf8');
    // Both inbox events: the submit is a web one (not the harness), the approve carries the override.
    expect(audit).toContain('"action":"submitted","to":"pending_replay","actor":"web"');
    expect(audit).toContain(`restore ancestor ${rootId}`);
  });

  it('kill switch: evolution.enabled false refuses every write and read behind the gate', async () => {
    const { childId } = await seed();
    writeFileSync(
      join(dataDir, 'config.yaml'),
      'evolution.enabled: false\nevolution.personalities: coder\n',
    );
    for (const [path, input] of [
      ['evolution/send', { variantId: childId }],
      ['evolution/restore', { variantId: childId, reason: 'r', clientId: 'tab-1' }],
      ['evolution/tree', { personalityId: 'coder' }],
    ] as const) {
      const res = await call(path, input, as());
      expect(res.status).toBe(409);
      expect((await errData(res)).code).toBe('evolution_disabled');
    }
    expect(submitted).toHaveLength(0);
    const status = (await json(await call('evolution/status', { personalityId: 'coder' }, as())))
      .json;
    expect(status.enabled).toBe(false);
  });

  it('a personality missing from evolution.personalities is 409 not_opted_in', async () => {
    writeFileSync(
      join(dataDir, 'config.yaml'),
      'evolution.enabled: true\nevolution.personalities: other\n',
    );
    const res = await call('evolution/tree', { personalityId: 'coder' }, as());
    expect(res.status).toBe(409);
    expect((await errData(res)).code).toBe('not_opted_in');
    await mkdir(join(dataDir, 'x'), { recursive: true });
  });
});
