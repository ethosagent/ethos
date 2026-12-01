import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EVOLUTION_DB_RELATIVE,
  type EvalSuitePort,
  type InboxVariantView,
  SQLiteEvolutionArchive,
  type VariantInboxPort,
  type VariantSubmission,
} from '@ethosagent/harness-evolution';
import { serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireEvolutionLock } from '../evolution';
import { createHarness, type HarnessDeps } from '../harness';

// Plan 05 Task C5, the facade behind `ethos harness ...`: opt-in gates, init, climb (stubbed
// suite/mutator/loops), tree, status, show, diff, reconcile hook.

let home: string;
let dir: string;
const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-harness-'));
  dir = join(home, 'personalities', 'coder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), SOUL);
  writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n- terminal\n');
  writeFileSync(join(dir, 'config.yaml'), 'name: Coder\nmodel: m\n');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const settings = {
  enabled: true,
  personalities: ['coder'],
  evalMode: 'dry' as const,
  mutatorModel: '',
  maxGenerations: 2,
  childrenPerGeneration: 2,
  smokeTasks: 5,
  maxTrainTasks: 40,
  maxCostUsdPerGeneration: 2,
  maxCostUsdPerRun: 10,
  patience: 3,
  heldout: {
    perRun: 2,
    maxQueriesPerVersion: 20,
    minDelta: 0.03,
    minVerifiedShare: 0.7,
    maxCostRatio: 1.25,
  },
};

const suite: EvalSuitePort = {
  async resolve(personalityId) {
    return { suiteId: 's', version: 'v1', personalityId };
  },
  async tasks(_s, split) {
    return split === 'train'
      ? [
          { id: 't1', split: 'train', prompt: 'p1' },
          { id: 't2', split: 'train', prompt: 'p2' },
        ]
      : [{ id: 'h1', split: 'heldout', prompt: 'hp' }];
  },
  async run(input) {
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
      totalCostUsd: 0.02,
      stoppedBy: 'complete' as const,
    };
  },
};

function deps(over: Partial<HarnessDeps> = {}): HarnessDeps {
  const reconciled: string[] = [];
  const d: HarnessDeps = {
    settings,
    wiringConfig: {} as never,
    storage: new FsStorage(),
    dataDir: home,
    workingDir: home,
    log: { info() {}, warn() {}, error() {} } as never,
    personalityKind: async (id) =>
      id === 'coder' ? 'user' : id === 'researcher' ? 'builtin' : null,
    createLLM: async () => {
      throw new Error('LLM not used with overrides');
    },
    reconcilePromotions: async () => void reconciled.push('x'),
    overrides: {
      suite: () => suite,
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
    ...over,
  };
  (d as HarnessDeps & { reconciled: string[] }).reconciled = reconciled;
  return d;
}

describe('createHarness', () => {
  it('refuses commands when evolution.enabled is false, before touching the archive', async () => {
    const h = createHarness(deps({ settings: { ...settings, enabled: false } }));
    await expect(h.init('coder')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(h.tree('coder')).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    h.close();
  });

  it('refuses a built-in personality with the duplicate hint', async () => {
    const h = createHarness(deps({ settings: { ...settings, personalities: ['researcher'] } }));
    await expect(h.init('researcher')).rejects.toMatchObject({ code: 'PERSONALITY_READ_ONLY' });
    h.close();
  });

  it('calls reconcilePromotions first on every command', async () => {
    const d = deps();
    const h = createHarness(d);
    await h.init('coder');
    await h.status('coder');
    await h.tree('coder');
    expect((d as HarnessDeps & { reconciled: string[] }).reconciled).toHaveLength(3);
    h.close();
  });

  it('throttles reconcile when asked: once per interval, every call otherwise', async () => {
    let t = 1000;
    const d = deps();
    const h = createHarness({ ...d, reconcileThrottle: { minIntervalMs: 2000, now: () => t } });
    await h.init('coder');
    await h.status('coder');
    t += 1999;
    await h.tree('coder');
    expect((d as HarnessDeps & { reconciled: string[] }).reconciled).toHaveLength(1);
    t += 2;
    await h.tree('coder');
    expect((d as HarnessDeps & { reconciled: string[] }).reconciled).toHaveLength(2);
    h.close();
  });

  it('init inserts the live root once and writes nothing to the personality dir', async () => {
    const h = createHarness(deps());
    const a = await h.init('coder');
    const b = await h.init('coder');
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.rootId).toBe(a.rootId);
    expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(SOUL);
    h.close();
  });

  it('climb admits a better child; tree, status, show and diff describe it', async () => {
    const h = createHarness(deps());
    const run = await h.climb('coder', {
      tasksPath: 'unused',
      expectedPath: 'unused',
      generations: 1,
    });
    expect(run.generations[0]?.outcome).toBe('admitted');

    const tree = await h.tree('coder');
    expect(tree.nodes).toHaveLength(2);
    expect(tree.nodes[0]).toMatchObject({ status: 'root', depth: 0 });
    expect(tree.nodes[1]).toMatchObject({ status: 'admitted', depth: 1 });
    expect(tree.nodes[1]?.alpha).toBe(1);

    const status = await h.status('coder');
    expect(status.counts).toMatchObject({ root: 1, admitted: 1 });
    expect(status.bestAlpha).toBe(1);

    const childId = run.generations[0]?.childId ?? '';
    const show = await h.show(childId.slice(0, 10));
    expect(show.variant.id).toBe(childId);
    expect(show.op?.kind).toBe('expression.rewrite');
    expect(show.lineage).toHaveLength(2);

    const diff = await h.diff(childId.slice(0, 10));
    expect(diff.changed).toEqual(['SOUL.md']);
    expect(diff.files[0]?.after).toContain('Wow great.');
    expect(diff.files[0]?.before).toContain('Be brief.');

    // Live files never change (D6).
    expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(SOUL);
    h.close();
  });

  it('show refuses an ambiguous or unknown prefix', async () => {
    const h = createHarness(deps());
    await h.init('coder');
    await expect(h.show('zzzzzzzz')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    h.close();
  });

  it('show and diff apply the per-personality gate to the resolved variant', async () => {
    const h1 = createHarness(deps());
    const run = await h1.climb('coder', { tasksPath: 'u', expectedPath: 'u', generations: 1 });
    const childId = run.generations[0]?.childId ?? '';
    h1.close();
    const h2 = createHarness(deps({ settings: { ...settings, personalities: ['other'] } }));
    await expect(h2.show(childId)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(h2.diff(childId)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    h2.close();
  });

  it('a model change forces the root to be re-evaluated (context hash, D17)', async () => {
    const trainRuns: string[] = [];
    const counting: EvalSuitePort = {
      ...suite,
      async run(input) {
        if (input.split === 'train') trainRuns.push(input.variant.variantId);
        return suite.run(input);
      },
    };
    const mk = (model: string) =>
      createHarness(
        deps({
          wiringConfig: { model } as never,
          overrides: { ...deps().overrides, suite: () => counting },
        }),
      );
    const req = { tasksPath: 'u', expectedPath: 'u', generations: 1 };
    const a = mk('m1');
    const first = await a.climb('coder', req);
    const second = await a.climb('coder', req);
    a.close();
    const rootRuns = () => trainRuns.filter((id) => id === first.rootId).length;
    expect(second.rootId).toBe(first.rootId);
    expect(rootRuns()).toBe(1); // same model: the old root score is reused
    const b = mk('m2');
    await b.climb('coder', req);
    b.close();
    expect(rootRuns()).toBe(2); // new model: re-evaluated, old score not reused
  });
});

// Plan 05 Task D4: send, restore and the inbox-bound reconcile hook.
describe('createHarness send / restore / reconcile', () => {
  class FakeInbox implements VariantInboxPort {
    submitted: VariantSubmission[] = [];
    views: InboxVariantView[] = [];
    async submit(s: VariantSubmission) {
      this.submitted.push(s);
      return { candidateId: `c-${this.submitted.length}` };
    }
    async list() {
      return this.views;
    }
  }
  const req = { tasksPath: 'u', expectedPath: 'u', generations: 1 };
  /** The held-out win clause needs n >= 10, so this suite has ten held-out tasks. */
  const tenHeldout: EvalSuitePort = {
    ...suite,
    async tasks(s, split) {
      return split === 'train'
        ? suite.tasks(s, split)
        : Array.from({ length: 10 }, (_, i) => ({
            id: `h${i}`,
            split: 'heldout' as const,
            prompt: 'hp',
          }));
    },
    async run(input) {
      const heldoutIds = Array.from({ length: 10 }, (_, i) => `h${i}`);
      return suite.run({
        ...input,
        ...(input.split === 'heldout' && !input.taskIds ? { taskIds: heldoutIds } : {}),
      });
    },
  };
  // This suite has no verifier, so the win needs `minVerifiedShare: 0` (the v0 "unverified" posture).
  const unverifiedOk = { ...settings, heldout: { ...settings.heldout, minVerifiedShare: 0 } };
  const withWin = (inbox: VariantInboxPort) =>
    deps({
      inbox,
      settings: unverifiedOk,
      overrides: { ...deps().overrides, suite: () => tenHeldout },
    });

  it('send submits the climb winner (it holds a recorded held-out win) and never touches live files', async () => {
    const inbox = new FakeInbox();
    const h = createHarness(withWin(inbox));
    const run = await h.climb('coder', req);
    const childId = run.generations[0]?.childId ?? '';
    const sent = await h.send(childId.slice(0, 10), req);
    expect(sent).toMatchObject({ candidateId: 'c-1', variantId: childId, files: ['SOUL.md'] });
    expect(sent.approve).toBe(
      'ethos learning approve c-1 --override "held-out win recorded by ethos harness"',
    );
    expect(inbox.submitted[0]?.evidenceRef).toContain(`:${childId}`);
    expect(inbox.submitted[0]?.digest).toContain('unverified held-out');
    expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(SOUL);
    await expect(h.send(childId, req)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    h.close();
  });

  it("send refuses a win measured under another model (today's context, D17)", async () => {
    const inbox = new FakeInbox();
    const mk = (model: string) =>
      createHarness({
        ...withWin(inbox),
        wiringConfig: { model } as never,
      });
    const a = mk('m1');
    const run = await a.climb('coder', req);
    const childId = run.generations[0]?.childId ?? '';
    a.close();
    const b = mk('m2');
    await expect(b.send(childId, req)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(inbox.submitted).toEqual([]);
    b.close();
    const c = mk('m1');
    expect(await c.send(childId, req)).toMatchObject({ candidateId: 'c-1' });
    c.close();
  });

  it('send refuses without an inbox, and a variant with no held-out win', async () => {
    const h = createHarness(deps());
    const run = await h.climb('coder', req);
    const childId = run.generations[0]?.childId ?? '';
    await expect(h.send(childId, req)).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
    h.close();
    const inbox = new FakeInbox();
    const h2 = createHarness(deps({ inbox }));
    const root = (await h2.tree('coder')).nodes[0]?.id ?? '';
    await expect(h2.send(root, req)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    h2.close();
  });

  it('restore submits an ancestor through the inbox with the restore hint', async () => {
    const inbox = new FakeInbox();
    const h = createHarness(withWin(inbox));
    const run = await h.climb('coder', req);
    const childId = run.generations[0]?.childId ?? '';
    // The inbox promoted the child: live now equals it.
    writeFileSync(join(dir, 'SOUL.md'), (await h.diff(childId)).files[0]?.after ?? '');
    const r = await h.restore('coder', run.rootId);
    expect(r.candidateId).toBe('c-1');
    expect(r.approve).toBe(
      `ethos learning approve c-1 --override "restore ancestor ${run.rootId}"`,
    );
    expect(inbox.submitted[0]?.evidenceRef).toBe(`restore:${run.rootId}`);
    expect(inbox.submitted[0]?.submitter).toBeUndefined();
    await expect(h.restore('other', run.rootId)).rejects.toMatchObject({
      code: 'PERSONALITY_NOT_FOUND',
    });
    h.close();
  });

  it('send without suite paths resolves them from the run that recorded the win; a run without paths is no_suite', async () => {
    const inbox = new FakeInbox();
    const h = createHarness(withWin(inbox));
    const run = await h.climb('coder', {
      ...req,
      tasksPath: '/x/tasks.jsonl',
      expectedPath: '/x/exp.jsonl',
    });
    const childId = run.generations[0]?.childId ?? '';
    await expect(h.send(childId)).resolves.toMatchObject({ candidateId: 'c-1' });
    h.close();

    const bare = createHarness(withWin(new FakeInbox()));
    // A run recorded without suite paths (a test seam, or a run from before archive v3).
    const a = new SQLiteEvolutionArchive(join(home, EVOLUTION_DB_RELATIVE));
    a.database.exec('UPDATE runs SET tasks_path = NULL, expected_path = NULL');
    a.close();
    await expect(bare.send(childId)).rejects.toMatchObject({
      code: 'CONFIG_MISSING',
      details: { refusal: 'no_suite' },
    });
    bare.close();
  });

  it('restore carries the submitter origin and actor; the CLI passes none', async () => {
    const inbox = new FakeInbox();
    const h = createHarness(withWin(inbox));
    const run = await h.climb('coder', req);
    const childId = run.generations[0]?.childId ?? '';
    writeFileSync(join(dir, 'SOUL.md'), (await h.diff(childId)).files[0]?.after ?? '');
    await h.restore('coder', run.rootId, { origin: 'web', actor: 'web' });
    expect(inbox.submitted[0]?.submitter).toEqual({ origin: 'web', actor: 'web' });
    h.close();
  });

  it('typed refusals: diff with no parent, a variant of another personality, a malformed constitution', async () => {
    const inbox = new FakeInbox();
    const h = createHarness(withWin(inbox));
    const run = await h.climb('coder', req);
    await expect(h.diff(run.rootId)).rejects.toMatchObject({ details: { refusal: 'no_parent' } });
    h.close();
    const other = createHarness({
      ...withWin(inbox),
      personalityKind: async () => 'user',
      settings: { ...unverifiedOk, personalities: ['coder', 'other'] },
    });
    await expect(other.restore('other', run.rootId)).rejects.toMatchObject({
      details: { refusal: 'variant_mismatch' },
    });
    other.close();

    writeFileSync(join(home, 'constitution.yaml'), 'rules: [unterminated');
    const { checks: _drop, ...noChecks } = deps({ inbox }).overrides ?? {};
    const bad = createHarness({ ...withWin(inbox), overrides: noChecks });
    await expect(bad.restore('coder', run.rootId)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      details: { refusal: 'config_invalid' },
    });
    bad.close();
  });

  it('every command reconciles the archive from the inbox first', async () => {
    const inbox = new FakeInbox();
    const h = createHarness(deps({ inbox }));
    const run = await h.climb('coder', req);
    const childId = run.generations[0]?.childId ?? '';
    expect((await h.status('coder')).live).toBeNull();
    inbox.views = [
      {
        candidateId: 'c-9',
        variantId: childId,
        status: 'promoted',
        baseVariantId: run.rootId,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const status = await h.status('coder');
    expect(status.live).toBe(childId);
    expect((await h.tree('coder')).nodes.find((n) => n.id === childId)).toMatchObject({
      promotionState: 'promoted',
      live: true,
    });
    h.close();
  });
});

// Plan 05 Task E5: `run` over the same composition as `climb`.
describe('createHarness run', () => {
  const req = { tasksPath: 'u', expectedPath: 'u', generations: 1, seed: 11 };

  it('runs the open-ended loop through the gate and never submits to the inbox (O1)', async () => {
    const submitted: unknown[] = [];
    const inbox: VariantInboxPort = {
      submit: async (s) => {
        submitted.push(s);
        return { candidateId: 'c-1' };
      },
      list: async () => [],
    };
    const h = createHarness(deps({ inbox }));
    const r = await h.run('coder', req);
    expect(r.generations[0]).toMatchObject({ outcome: 'admitted', reason: 'better' });
    // childrenPerGeneration 2 with a constant mutator: the second child is a dedupe hit.
    expect(r.generations.map((g) => g.outcome)).toEqual(['admitted', 'dedupe']);
    expect(submitted).toEqual([]);
    expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(SOUL);
    h.close();
  });

  it('is gated like every method', async () => {
    const h = createHarness(deps({ settings: { ...settings, personalities: ['other'] } }));
    await expect(h.run('coder', req)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    h.close();
  });

  it('second concurrent run refuses with the holder pid', async () => {
    const held = await acquireEvolutionLock(home, 'coder');
    expect(held).not.toBeNull();
    const h = createHarness(deps());
    await expect(h.run('coder', req)).rejects.toMatchObject({
      code: 'JOB_LOCK_FAILED',
      cause: expect.stringContaining(`pid ${process.pid}`),
    });
    await held?.release();
    await expect(h.run('coder', req)).resolves.toMatchObject({ personalityId: 'coder' });
    h.close();
  });
});
