import { serializeLivingSoul } from '@ethosagent/personalities';
import type { ContentStore } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { VariantBlobs } from '../blobs';
import { contextHashes } from '../context-hash';
import {
  type ClimbDeps,
  type EvolutionOptions,
  type LivePersonality,
  runEvolution,
} from '../generation';
import { applyOp, sha256Hex, variantIdOf } from '../manifest';
import { SQLiteEvolutionArchive } from '../store';
import type {
  EvalSuitePort,
  EvalTaskRef,
  EvalTaskScore,
  MaterializedVariant,
  MutationOp,
  VariantRow,
} from '../types';

// Plan 05 Tasks E3 and E4 (loop half): staged evaluation, admission reasons, budgets, patience,
// re-anchoring and the multi-contender held-out step, over stub ports.

const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });
// Five tools: toolBucket 1. Removing two gives toolBucket 0, a different quality-diversity cell.
const LIVE_FILES: Record<string, string | null> = {
  'SOUL.md': SOUL,
  'toolset.yaml': '- a\n- b\n- c\n- d\n- e\n',
  'config.yaml': 'name: Sage\nmodel: m1\n',
};
const live: LivePersonality = {
  dir: '/h/personalities/sage',
  files: LIVE_FILES,
  hasSkillsDir: false,
};

class MemoryStore implements ContentStore {
  readonly blobs = new Map<string, string>();
  async put(c: string) {
    const h = sha256Hex(c);
    this.blobs.set(h, c);
    return h;
  }
  async get(h: string) {
    return this.blobs.get(h) ?? null;
  }
  async has(h: string) {
    return this.blobs.has(h);
  }
  hash(c: string) {
    return sha256Hex(c);
  }
}

const TRAIN: EvalTaskRef[] = ['t1', 't2', 't3', 't4'].map((id) => ({
  id,
  split: 'train',
  prompt: `prompt ${id}`,
}));
const HELDOUT: EvalTaskRef[] = Array.from({ length: 10 }, (_, i) => ({
  id: `h${String(i).padStart(2, '0')}`,
  split: 'heldout',
  prompt: `secret heldout ${i}`,
}));

const text = (v: MaterializedVariant): string =>
  v.shadows.map((s) => `${s.path}=${s.content ?? ''}`).join('\n');
const has = (v: MaterializedVariant, s: string): boolean => text(v).includes(s);

interface Call {
  variantId: string;
  split: string;
  tasks: number;
}

function stub(
  scoreOf: (v: MaterializedVariant, split: string, taskId: string) => number,
  over: { stoppedBy?: (call: number) => 'complete' | 'budget' | 'error' } = {},
) {
  const calls: Call[] = [];
  const suite: EvalSuitePort = {
    async resolve(personalityId) {
      return { suiteId: 's', version: 'v1', personalityId };
    },
    async tasks(_s, split) {
      return split === 'train' ? TRAIN : HELDOUT;
    },
    async run(input) {
      const pool = input.split === 'train' ? TRAIN : HELDOUT;
      const ids = input.taskIds ?? pool.map((t) => t.id);
      calls.push({ variantId: input.variant.variantId, split: input.split, tasks: ids.length });
      const scores: EvalTaskScore[] = ids.map((id) => {
        const s = scoreOf(input.variant, input.split, id);
        return {
          taskId: id,
          score: s,
          passed: s >= 1,
          method: 'contains',
          verified: false,
          feedback: input.split === 'train' ? 'fb' : null,
          response: 'r',
          toolCalls: [],
          costUsd: 0.1,
          error: null,
          flags: [],
        };
      });
      return {
        suite: input.suite,
        split: input.split,
        scores,
        totalCostUsd: ids.length * 0.1,
        stoppedBy: over.stoppedBy?.(calls.length) ?? 'complete',
      };
    },
  };
  return { suite, calls };
}

const open: SQLiteEvolutionArchive[] = [];
afterEach(() => {
  for (const a of open.splice(0)) a.close();
});

function setup(suite: EvalSuitePort, ops: MutationOp[], over: Partial<ClimbDeps> = {}) {
  const archive = new SQLiteEvolutionArchive(':memory:');
  open.push(archive);
  const store = new MemoryStore();
  let i = 0;
  const deps: ClimbDeps = {
    archive,
    blobs: new VariantBlobs(store),
    suite,
    loopFactory: async () => ({
      loop: {},
      runOptions: { dryRun: true, temperature: 0 },
      dispose: async () => {},
    }),
    mutator: { propose: async () => ops[Math.min(i++, ops.length - 1)] ?? null },
    checks: { validate: async () => ({ ok: true }) },
    textChecks: { secrets: () => false, injection: () => false },
    redact: (s) => s,
    readLive: async () => live,
    context: { evalMode: 'dry' },
    now: () => '2026-12-01T00:00:00.000Z',
    ...over,
  };
  return { deps, archive };
}

const opts = (over: Partial<EvolutionOptions> = {}): EvolutionOptions => ({
  personalityId: 'sage',
  generations: 1,
  maxCostUsdPerRun: 100,
  maxCostUsdPerGeneration: 100,
  maxTrainTasks: 40,
  childrenPerGeneration: 1,
  smokeTasks: 0,
  seed: 1,
  ...over,
});
const rewrite = (t: string): MutationOp => ({
  kind: 'expression.rewrite',
  text: `${t}\n`,
  rationale: 'r',
});
const removeTools = (tools: string[]): MutationOp => ({
  kind: 'toolset.remove',
  tools,
  rationale: 'r',
});
const reasonOf = (a: SQLiteEvolutionArchive, id: string | null) =>
  a.getVariant(id ?? '')?.statusReason;

describe('runEvolution: staged evaluation (D11)', () => {
  it('smoke stage prunes: a bad child costs only the smoke tasks', async () => {
    const { suite, calls } = stub((v) => (has(v, 'Awful') ? 0 : 0.5));
    const { deps, archive } = setup(suite, [rewrite('Awful')]);
    const res = await runEvolution(deps, opts({ smokeTasks: 2 }));
    const child = res.generations[0];
    expect(child?.outcome).toBe('rejected');
    expect(child?.reason).toBe('smoke');
    expect(reasonOf(archive, child?.childId ?? null)).toBe('smoke');
    const childCalls = calls.filter((c) => c.variantId === child?.childId);
    expect(childCalls).toEqual([{ variantId: child?.childId, split: 'train', tasks: 2 }]);
    // a smoke-pruned child is not a valid child: it never lowers its parent's weight.
    expect(
      archive.eligible('sage', res.contextHash).find((e) => e.id === res.rootId)?.children,
    ).toBe(0);
  });

  it('a child that passes smoke gets the full train run', async () => {
    const { suite, calls } = stub((v) => (has(v, 'Bee') ? 0.9 : 0.5));
    const { deps } = setup(suite, [rewrite('Bee')]);
    const res = await runEvolution(deps, opts({ smokeTasks: 2 }));
    expect(res.generations[0]?.outcome).toBe('admitted');
    expect(
      calls
        .filter((c) => c.split === 'train' && c.variantId === res.generations[0]?.childId)
        .map((c) => c.tasks),
    ).toEqual([2, 4]);
  });

  it('deferred when generation budget runs out (in flight)', async () => {
    // calls: 1 root, 2 child one, 3 child two -> budget.
    const { suite } = stub(() => 0.5, { stoppedBy: (n) => (n >= 3 ? 'budget' : 'complete') });
    const { deps, archive } = setup(suite, [rewrite('one'), rewrite('two')]);
    const res = await runEvolution(deps, opts({ childrenPerGeneration: 2 }));
    expect(res.generations.map((g) => g.outcome)).toEqual(['rejected', 'deferred']);
    expect(archive.getVariant(res.generations[1]?.childId ?? '')?.status).toBe('deferred');
    // the generation budget is not the run budget: the run ends naturally.
    expect(res.stopReason).toBe('generations');
  });

  it('deferred when generation budget runs out (before evaluation)', async () => {
    const { suite, calls } = stub(() => 0.5);
    let spent = 0;
    const { deps, archive } = setup(suite, [rewrite('one')], {
      mutatorCostUsd: () => (spent += 1),
    });
    const res = await runEvolution(deps, opts({ maxCostUsdPerGeneration: 0.5 }));
    const child = res.generations[0];
    expect(child?.outcome).toBe('deferred');
    expect(archive.getVariant(child?.childId ?? '')?.statusReason).toBe('budget');
    expect(calls.some((c) => c.variantId === child?.childId)).toBe(false);
  });

  it('patience stop', async () => {
    const { suite } = stub(() => 0.5);
    const { deps } = setup(suite, [rewrite('a'), rewrite('b'), rewrite('c'), rewrite('d')]);
    const res = await runEvolution(deps, opts({ generations: 5, patience: 2 }));
    expect(res.stopReason).toBe('patience');
    expect(res.generations).toHaveLength(2);
  });

  it('children per generation: k parents draw k children', async () => {
    const { suite } = stub(() => 0.5);
    const { deps, archive } = setup(suite, [rewrite('a'), rewrite('b'), rewrite('c')]);
    const res = await runEvolution(deps, opts({ childrenPerGeneration: 3 }));
    expect(res.generations).toHaveLength(3);
    expect(
      archive.database.prepare('SELECT parent_ids FROM generations').get()?.parent_ids,
    ).toContain(res.rootId);
  });

  it('clade counts updated: each archived child bumps its ancestors', async () => {
    const { suite } = stub((v) => (has(v, 'Bee') ? 0.9 : 0.5));
    const { deps, archive } = setup(suite, [rewrite('Bee1'), rewrite('Same')]);
    const res = await runEvolution(deps, opts({ generations: 2, patience: 9 }));
    const row = archive.database
      .prepare('SELECT descendants, admitted_descendants FROM clade_counts WHERE variant_id = ?')
      .get(res.rootId);
    expect(row?.descendants).toBe(
      res.generations.filter((g) => g.childId !== null && g.outcome !== 'dedupe').length,
    );
    expect(row?.admitted_descendants).toBeGreaterThanOrEqual(1);
  });

  it('a seed fixes the parent sequence', async () => {
    const parents = async (seed: number) => {
      const { suite } = stub((v) => (has(v, 'Bee') ? 0.9 : 0.5));
      const { deps } = setup(suite, [
        rewrite('Bee1'),
        rewrite('Bee2'),
        rewrite('Bee3'),
        rewrite('Bee4'),
      ]);
      const r = await runEvolution(deps, opts({ generations: 3, childrenPerGeneration: 2, seed }));
      return r.generations.map((g) => g.parentAlpha);
    };
    expect(await parents(5)).toEqual(await parents(5));
  });
});

describe('runEvolution: admission reasons (D10)', () => {
  it('better, pareto:N and cell:(x,y) are recorded as status_reason', async () => {
    const { suite } = stub((v, _split, id) => {
      if (has(v, 'Bee')) return 0.9; // better
      if (has(v, 'Niche')) return id === 't1' || id === 't2' ? 1 : 0; // alpha .5, best on two tasks
      return 0.4;
    });
    const { deps, archive } = setup(suite, [
      rewrite('Bee'),
      rewrite('Niche'),
      removeTools(['d', 'e']),
    ]);
    const res = await runEvolution(deps, opts({ generations: 3, patience: 9, heldoutPerRun: 0 }));
    const byOp = (i: number) => reasonOf(archive, res.generations[i]?.childId ?? null);
    expect(byOp(0)).toBe('better');
    // Niche scores 1 on t1/t2 where the best peer (Bee) has .9: strictly best on two tasks.
    expect(byOp(1)).toBe('pareto:2');
    expect(byOp(2)).toBe('cell:(0,0)');
    expect(res.generations.map((g) => g.outcome)).toEqual(['admitted', 'admitted', 'admitted']);
  });

  it('rejected children are archived with the reason', async () => {
    const { suite } = stub(() => 0.5);
    const { deps, archive } = setup(suite, [rewrite('Same')]);
    const res = await runEvolution(deps, opts());
    const row = archive.getVariant(res.generations[0]?.childId ?? '');
    expect(row?.status).toBe('rejected');
    expect(row?.statusReason).toBe('no_gain');
    expect(row?.op?.kind).toBe('expression.rewrite');
  });
});

describe('runEvolution: re-anchor (D17)', () => {
  it('re-anchor on context change evaluates live + top 3 first', async () => {
    const { suite, calls } = stub(() => 0.5);
    const { deps, archive } = setup(suite, [rewrite('x')]);
    const first = await runEvolution(deps, opts({ generations: 0, reanchorTop: 3 }));
    const oldCtx = contextHashes('v1', { evalMode: 'dry' }).train;
    const ids: string[] = [];
    for (const [i, alpha] of [0.6, 0.9, 0.7, 0.8].entries()) {
      const files = applyOp(LIVE_FILES, rewrite(`seed ${i}`));
      await deps.blobs.put(files);
      const manifest = deps.blobs.hashesOf(files);
      const id = variantIdOf({ personalityId: 'sage', files: manifest });
      ids.push(id);
      const row: VariantRow = {
        id,
        personalityId: 'sage',
        parentId: first.rootId,
        epoch: first.epoch,
        origin: 'mutation',
        manifest,
        op: rewrite(`seed ${i}`),
        status: 'admitted',
        statusReason: 'better',
        toolBucket: 1,
        promptBucket: 0,
        staticPromptBytes: 10,
        runId: first.runId,
        generation: 1,
        promotionState: 'none',
        candidateId: null,
        createdAt: `2026-12-01T00:00:0${i}.000Z`,
      };
      archive.insertVariant(row);
      archive.recordEvaluation(
        {
          id: `old${i}`,
          variantId: id,
          contextHash: oldCtx,
          split: 'train',
          stage: 'full',
          suiteVersion: 'v1',
          n: 4,
          meanScore: alpha,
          passes: 0,
          verifiedShare: 0,
          costUsd: 0,
          stoppedBy: 'complete',
          createdAt: 'z',
        },
        [],
      );
    }
    calls.length = 0;
    deps.context = { evalMode: 'dry', playbookHash: 'new-lesson' };
    const res = await runEvolution(deps, opts({ generations: 0, reanchorTop: 3 }));
    const trainOrder = calls.filter((c) => c.split === 'train').map((c) => c.variantId);
    // live first, then the three best old alphas (0.9, 0.8, 0.7); the 0.6 variant is left behind.
    expect(trainOrder).toEqual([res.rootId, ids[1], ids[3], ids[2]]);
    expect(res.reanchored).toEqual([ids[1], ids[3], ids[2]]);
    expect(archive.eligible('sage', res.contextHash).map((e) => e.id)).not.toContain(ids[0]);
  });
});

describe('runEvolution: held-out (D12)', () => {
  const better = (v: MaterializedVariant) => (has(v, 'Bee') ? 0.9 : 0.5);

  it('evaluates up to heldoutPerRun contenders; live held-out is evaluated once per context', async () => {
    const { suite, calls } = stub(better);
    const { deps, archive } = setup(suite, [rewrite('Bee1'), rewrite('Bee2'), rewrite('Bee3')]);
    const res = await runEvolution(deps, opts({ childrenPerGeneration: 3, heldoutPerRun: 2 }));
    expect(res.contenders).toHaveLength(2);
    expect(res.contenders.every((c) => c.wins)).toBe(true);
    expect(res.contenders[0]?.notes).toEqual(['unverified held-out']);
    expect(archive.quotaUsed('sage', 'v1')).toBe(2);
    const held = calls.filter((c) => c.split === 'heldout');
    expect(held).toHaveLength(3); // two contenders + live, once
    expect(held.filter((c) => c.variantId === res.rootId)).toHaveLength(1);
  });

  it('R8 quota per suite version stops the queries', async () => {
    const { suite } = stub(better);
    const { deps, archive } = setup(suite, [rewrite('Bee1'), rewrite('Bee2')]);
    const res = await runEvolution(
      deps,
      opts({ childrenPerGeneration: 2, heldoutPerRun: 2, maxHeldoutQueriesPerVersion: 1 }),
    );
    expect(archive.quotaUsed('sage', 'v1')).toBe(1);
    expect(res.contenders).toHaveLength(1);
  });

  it('uses the full gate: a verifier floor blocks an unverified win, with the reason', async () => {
    const { suite } = stub(better);
    const { deps } = setup(suite, [rewrite('Bee1')]);
    const res = await runEvolution(deps, opts({ heldoutMinVerifiedShare: 0.7 }));
    expect(res.heldout?.wins).toBe(false);
    expect(res.heldout?.reasons).toContain('unverified');
  });

  it('a run submits nothing: no candidate, no promotion state', async () => {
    const { suite } = stub(better);
    const { deps, archive } = setup(suite, [rewrite('Bee1')]);
    await runEvolution(deps, opts());
    expect(
      archive.variants('sage').every((v) => v.candidateId === null && v.promotionState === 'none'),
    ).toBe(true);
  });

  it('live files are not mutated', async () => {
    const { suite } = stub(better);
    const before = JSON.stringify(LIVE_FILES);
    const { deps } = setup(suite, [rewrite('Bee1')]);
    await runEvolution(deps, opts());
    expect(JSON.stringify(LIVE_FILES)).toBe(before);
  });
});

describe('runEvolution: held-out quota, seeds, abort (Phase E review)', () => {
  const better = (v: MaterializedVariant) => (has(v, 'Bee') ? 0.9 : 0.5);
  const seedsOf = (a: SQLiteEvolutionArchive): number[] =>
    a.database
      .prepare('SELECT seed FROM runs ORDER BY rowid')
      .all()
      .map((r: { seed: number }) => r.seed);

  it('a suite that throws on held-out still spends the quota', async () => {
    const { suite } = stub(better);
    const throwing: EvalSuitePort = {
      ...suite,
      run: async (input) => {
        if (input.split === 'heldout') throw new Error('suite exploded');
        return suite.run(input);
      },
    };
    const { deps, archive } = setup(throwing, [rewrite('Bee1')]);
    await expect(runEvolution(deps, opts())).rejects.toThrow('suite exploded');
    expect(archive.quotaUsed('sage', 'v1')).toBe(1);
  });

  it('a failed score write on held-out still spends the quota', async () => {
    const { suite } = stub(better);
    const nan: EvalSuitePort = {
      ...suite,
      run: async (input) => {
        const r = await suite.run(input);
        if (input.split !== 'heldout') return r;
        return { ...r, scores: r.scores.map((s) => ({ ...s, score: Number.NaN })) };
      },
    };
    const { deps, archive } = setup(nan, [rewrite('Bee1')]);
    await expect(runEvolution(deps, opts())).rejects.toThrow();
    expect(archive.quotaUsed('sage', 'v1')).toBe(1);
  });

  it('contenders are variants admitted in THIS run', async () => {
    const { suite, calls } = stub(better);
    const { deps, archive } = setup(suite, [rewrite('Bee1')]);
    await runEvolution(deps, opts());
    const heldoutBefore = calls.filter((c) => c.split === 'heldout').length;
    const quotaBefore = archive.quotaUsed('sage', 'v1');
    // Same op again: a dedupe hit, so nothing is admitted in run 2 and nothing is queried.
    const again = await runEvolution(deps, opts({ seed: 2 }));
    expect(again.contenders).toEqual([]);
    expect(calls.filter((c) => c.split === 'heldout')).toHaveLength(heldoutBefore);
    expect(archive.quotaUsed('sage', 'v1')).toBe(quotaBefore);
  });

  it('two runs without --seed store different random seeds', async () => {
    const { suite } = stub(better);
    const { deps, archive } = setup(suite, [rewrite('Bee1'), rewrite('Bee2')]);
    const a = await runEvolution(deps, opts({ seed: undefined }));
    const b = await runEvolution(deps, opts({ seed: undefined }));
    const [sa, sb] = seedsOf(archive);
    expect(sa).toBe(a.seed);
    expect(sb).toBe(b.seed);
    expect(a.seed).not.toBe(b.seed);
    expect(Number.isInteger(a.seed) && a.seed >= 0 && a.seed < 2 ** 32).toBe(true);
  });

  it('an abort during held-out ends the run as aborted', async () => {
    const { suite } = stub(better);
    const ac = new AbortController();
    const aborting: EvalSuitePort = {
      ...suite,
      run: async (input) => {
        const r = await suite.run(input);
        if (input.split === 'heldout') ac.abort();
        return r;
      },
    };
    const { deps } = setup(aborting, [rewrite('Bee1'), rewrite('Bee2')]);
    const res = await runEvolution(
      deps,
      opts({ childrenPerGeneration: 2, heldoutPerRun: 2, signal: ac.signal }),
    );
    expect(res.stopReason).toBe('aborted');
  });

  it('an unverified-only failure carries the minVerifiedShare hint', async () => {
    const { suite } = stub(better);
    const { deps } = setup(suite, [rewrite('Bee1')]);
    const res = await runEvolution(deps, opts({ heldoutMinVerifiedShare: 0.7 }));
    expect(res.heldout?.hint).toBe(
      "held-out tasks are unverified; set evolution.heldout.minVerifiedShare: 0 to allow unverified promotions (digest will say 'unverified held-out')",
    );
  });
});
