import { serializeLivingSoul } from '@ethosagent/personalities';
import type { ContentStore } from '@ethosagent/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VariantBlobs } from '../blobs';
import { type ClimbDeps, type ClimbOptions, type LivePersonality, runClimb } from '../generation';
import { sha256Hex } from '../manifest';
import { SQLiteEvolutionArchive } from '../store';
import type {
  EvalSuitePort,
  EvalSuiteRunReport,
  EvalTaskRef,
  EvalTaskScore,
  MaterializedVariant,
  MutationOp,
} from '../types';

const SOUL = serializeLivingSoul({
  core: 'Core rules.\n',
  expression: 'Be brief.\n',
  learningLog: [],
});
const LIVE_FILES: Record<string, string | null> = {
  'SOUL.md': SOUL,
  'toolset.yaml': '- read_file\n- terminal\n- web_search\n',
  'config.yaml': 'name: Sage\nmodel: m1\n',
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
const heldoutTasks = (n: number): EvalTaskRef[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `h${String(i + 1).padStart(2, '0')}`,
    split: 'heldout' as const,
    prompt: `secret heldout h${i + 1}`,
  }));
const HELDOUT: EvalTaskRef[] = heldoutTasks(10);

function score(taskId: string, s: number): EvalTaskScore {
  return {
    taskId,
    score: s,
    passed: s >= 1,
    method: 'contains',
    verified: false,
    feedback: null,
    response: 'r',
    toolCalls: [],
    costUsd: 0.1,
    error: null,
    flags: [],
  };
}

/** Scores a variant by `scoreOf(variant)`; counts runs. */
function stubSuite(
  scoreOf: (v: MaterializedVariant, split: string) => number,
  over: {
    stoppedBy?: (call: number) => EvalSuiteRunReport['stoppedBy'];
    heldout?: EvalTaskRef[];
  } = {},
) {
  const calls: Array<{ variantId: string; split: string }> = [];
  const suite: EvalSuitePort = {
    async resolve(personalityId) {
      return { suiteId: 's', version: 'v1', personalityId };
    },
    async tasks(_s, split) {
      return split === 'train' ? TRAIN : (over.heldout ?? HELDOUT);
    },
    async run(input) {
      calls.push({ variantId: input.variant.variantId, split: input.split });
      const pool = input.split === 'train' ? TRAIN : (over.heldout ?? HELDOUT);
      const ids = input.taskIds ?? pool.map((t) => t.id);
      const s = scoreOf(input.variant, input.split);
      const stoppedBy = over.stoppedBy?.(calls.length) ?? 'complete';
      return {
        suite: input.suite,
        split: input.split,
        scores: ids.map((id) => ({
          ...score(id, s),
          feedback: input.split === 'train' ? 'fb' : null,
        })),
        totalCostUsd: ids.length * 0.1,
        stoppedBy,
      };
    },
  };
  return { suite, calls };
}

const noHits = { secrets: () => false, injection: () => false };
const live: LivePersonality = {
  dir: '/h/personalities/sage',
  files: LIVE_FILES,
  hasSkillsDir: false,
};

const open: SQLiteEvolutionArchive[] = [];
afterEach(() => {
  for (const a of open.splice(0)) a.close();
});

function setup(suite: EvalSuitePort, ops: Array<MutationOp | null>, over: Partial<ClimbDeps> = {}) {
  const archive = new SQLiteEvolutionArchive(':memory:');
  open.push(archive);
  const store = new MemoryStore();
  const proposed: unknown[] = [];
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
    mutator: {
      async propose(input) {
        proposed.push(input);
        return ops[Math.min(i++, ops.length - 1)] ?? null;
      },
    },
    checks: { validate: async () => ({ ok: true }) },
    textChecks: noHits,
    redact: (s) => s,
    readLive: async () => live,
    context: { evalMode: 'dry' },
    now: () => '2026-12-01T00:00:00.000Z',
    ...over,
  };
  return { deps, archive, store, proposed };
}

const opts = (over: Partial<ClimbOptions> = {}): ClimbOptions => ({
  personalityId: 'sage',
  generations: 2,
  maxCostUsdPerRun: 100,
  maxCostUsdPerGeneration: 100,
  maxTrainTasks: 40,
  ...over,
});

const rewrite = (text: string): MutationOp => ({
  kind: 'expression.rewrite',
  text,
  rationale: 'r',
});
const soulHasExpr = (v: MaterializedVariant, s: string) =>
  v.shadows.some((x) => x.path.endsWith('SOUL.md') && (x.content ?? '').includes(s));

describe('runClimb', () => {
  it('root inserted from live', async () => {
    const { suite } = stubSuite(() => 0.5);
    const { deps, archive } = setup(suite, [null]);
    const res = await runClimb(deps, opts({ generations: 1 }));
    const root = archive.getVariant(res.rootId);
    expect(root?.status).toBe('root');
    expect(root?.origin).toBe('live');
    expect(root?.epoch).toBe(0);
  });

  it('child better -> admitted and becomes parent', async () => {
    const { suite } = stubSuite((v) =>
      soulHasExpr(v, 'Bee') ? 0.9 : soulHasExpr(v, 'Be b') ? 0.5 : 0.3,
    );
    const { deps, archive } = setup(suite, [rewrite('Bee better.\n'), rewrite('Beeee even.\n')]);
    const res = await runClimb(deps, opts({ generations: 2 }));
    const first = res.generations[0]?.childId;
    expect(archive.getVariant(first ?? '')?.status).toBe('admitted');
    expect(res.generations[1]?.parentId).toBe(first);
    expect(res.bestId).not.toBe(res.rootId);
  });

  it('worse -> rejected, parent kept', async () => {
    const { suite } = stubSuite((v) => (soulHasExpr(v, 'worse') ? 0.1 : 0.5));
    const { deps, archive } = setup(suite, [rewrite('worse.\n'), rewrite('worse two.\n')]);
    const res = await runClimb(deps, opts({ generations: 2 }));
    expect(archive.getVariant(res.generations[0]?.childId ?? '')?.status).toBe('rejected');
    expect(res.generations[1]?.parentId).toBe(res.rootId);
    expect(res.bestId).toBe(res.rootId);
  });

  it('dedupe hit skips eval', async () => {
    const { suite, calls } = stubSuite(() => 0.5);
    const { deps } = setup(suite, [rewrite('same.\n')]);
    const res = await runClimb(deps, opts({ generations: 2, patience: 5 }));
    expect(res.generations[0]?.outcome).toBe('rejected');
    expect(res.generations[1]?.outcome).toBe('dedupe');
    // root once + one child; the duplicate was never evaluated.
    expect(calls.filter((c) => c.split === 'train')).toHaveLength(2);
  });

  it('invalid recorded with surface code, before variant checks run', async () => {
    const { suite } = stubSuite(() => 0.5);
    let validated = 0;
    const { deps, archive } = setup(
      suite,
      [{ kind: 'toolset.restore', tools: ['rm_rf'], rationale: 'r' }],
      {
        checks: {
          validate: async () => {
            validated++;
            return { ok: true };
          },
        },
      },
    );
    const res = await runClimb(deps, opts({ generations: 1 }));
    const child = archive.getVariant(res.generations[0]?.childId ?? '');
    expect(child?.status).toBe('invalid');
    expect(child?.statusReason).toContain('toolset_grew');
    expect(validated).toBe(0);
  });

  it('variant checks failure is recorded invalid with check code', async () => {
    const { suite } = stubSuite(() => 0.5);
    const { deps, archive } = setup(suite, [rewrite('ok.\n')], {
      checks: { validate: async () => ({ ok: false, code: 'loader', detail: 'bad' }) },
    });
    const res = await runClimb(deps, opts({ generations: 1 }));
    expect(archive.getVariant(res.generations[0]?.childId ?? '')?.statusReason).toContain(
      'check: loader',
    );
  });

  it('a secret refusal never stores the blob or the secret text in the op', async () => {
    const { suite } = stubSuite(() => 0.5);
    const { deps, archive, store } = setup(suite, [rewrite('key SECRET123\n')], {
      textChecks: { secrets: (s) => s.includes('SECRET123'), injection: () => false },
      redact: (s) => s.replaceAll('SECRET123', '[REDACTED]'),
    });
    const res = await runClimb(deps, opts({ generations: 1 }));
    const child = archive.getVariant(res.generations[0]?.childId ?? '');
    expect(child?.statusReason).toContain('secret');
    expect(JSON.stringify(child)).not.toContain('SECRET123');
    expect([...store.blobs.values()].join('')).not.toContain('SECRET123');
  });

  it('R7 budget stops mid-generation', async () => {
    const { suite } = stubSuite(() => 0.5, { stoppedBy: (n) => (n >= 2 ? 'budget' : 'complete') });
    const { deps, archive } = setup(suite, [rewrite('x.\n')]);
    const res = await runClimb(deps, opts({ generations: 5 }));
    expect(res.stopReason).toBe('budget');
    expect(res.generations).toHaveLength(1);
    expect(archive.getVariant(res.generations[0]?.childId ?? '')?.status).toBe('deferred');
  });

  it('per-run budget stops before the next generation', async () => {
    const { suite } = stubSuite(() => 0.5);
    // root eval costs 0.4 (4 tasks x 0.1); a 0.4 run budget allows the root only.
    const { deps } = setup(suite, [rewrite('x.\n')]);
    const res = await runClimb(deps, opts({ generations: 5, maxCostUsdPerRun: 0.4 }));
    expect(res.stopReason).toBe('budget');
    expect(res.generations).toHaveLength(0);
  });

  it('stops on abort signal', async () => {
    const { suite } = stubSuite(() => 0.5);
    const ac = new AbortController();
    ac.abort();
    const { deps } = setup(suite, [rewrite('x.\n')]);
    const res = await runClimb(deps, opts({ signal: ac.signal }));
    expect(res.stopReason).toBe('aborted');
  });

  it('held-out run once at end when best beats root by 0.05; result recorded', async () => {
    const { suite, calls } = stubSuite((v) => (soulHasExpr(v, 'Bee') ? 0.9 : 0.5));
    const { deps, archive } = setup(suite, [rewrite('Bee better.\n')]);
    const res = await runClimb(deps, opts({ generations: 1 }));
    expect(res.heldout?.wins).toBe(true);
    const held = calls.filter((c) => c.split === 'heldout');
    expect(held).toHaveLength(2); // contender + live (cached afterwards)
    expect(archive.quotaUsed('sage', 'v1')).toBe(1);
  });

  it('no held-out run when the best does not beat root by 0.05', async () => {
    const { suite, calls } = stubSuite(() => 0.5);
    const { deps } = setup(suite, [rewrite('x.\n')]);
    const res = await runClimb(deps, opts({ generations: 1 }));
    expect(res.heldout).toBeNull();
    expect(calls.some((c) => c.split === 'heldout')).toBe(false);
  });

  it('held-out text never reaches the mutator', async () => {
    const { suite } = stubSuite((v) => (soulHasExpr(v, 'Bee') ? 0.9 : 0.5));
    const { deps, proposed } = setup(suite, [rewrite('Bee better.\n'), rewrite('Beee.\n')]);
    await runClimb(deps, opts({ generations: 2 }));
    expect(JSON.stringify(proposed)).not.toContain('secret heldout');
  });

  it('live files are not mutated by a climb', async () => {
    const { suite } = stubSuite((v) => (soulHasExpr(v, 'Bee') ? 0.9 : 0.5));
    const snapshot = JSON.stringify(LIVE_FILES);
    const { deps } = setup(suite, [rewrite('Bee better.\n')]);
    await runClimb(deps, opts({ generations: 1 }));
    expect(JSON.stringify(LIVE_FILES)).toBe(snapshot);
    expect(JSON.stringify(live.files)).toBe(snapshot);
  });

  it('refuses when the lock is held and releases it after a run', async () => {
    const { suite } = stubSuite(() => 0.5);
    let released = 0;
    const held = setup(suite, [null], { acquireLock: async () => null });
    await expect(runClimb(held.deps, opts())).rejects.toThrow(/lock/i);
    const ok = setup(suite, [null], {
      acquireLock: async () => ({ release: async () => void released++ }),
    });
    await runClimb(ok.deps, opts({ generations: 1 }));
    expect(released).toBe(1);
  });

  it('refuses when there is no eval suite', async () => {
    const { suite } = stubSuite(() => 0.5);
    const { deps } = setup({ ...suite, resolve: async () => null }, [null]);
    await expect(runClimb(deps, opts())).rejects.toThrow(/eval suite/i);
  });

  it('a live edit starts a new epoch with parent = live pointer', async () => {
    const { suite } = stubSuite(() => 0.5);
    const first = setup(suite, [null]);
    const r1 = await runClimb(first.deps, opts({ generations: 1 }));
    first.deps.readLive = async () => ({
      ...live,
      files: { ...LIVE_FILES, 'config.yaml': 'name: Sage\nmodel: m2\n' },
    });
    first.deps.archive.setLive('sage', r1.rootId, 'x');
    const r2 = await runClimb(first.deps, opts({ generations: 1 }));
    expect(r2.rootId).not.toBe(r1.rootId);
    const root2 = first.archive.getVariant(r2.rootId);
    expect(root2?.epoch).toBe(1);
    expect(root2?.parentId).toBe(r1.rootId);
  });

  it('a held-out contender with fewer than 10 tasks cannot win', async () => {
    const { suite } = stubSuite((v) => (soulHasExpr(v, 'Bee') ? 0.9 : 0.5), {
      heldout: heldoutTasks(9),
    });
    const { deps } = setup(suite, [rewrite('Bee better.\n')]);
    const res = await runClimb(deps, opts({ generations: 1 }));
    expect(res.heldout?.wins).toBe(false);
    expect(res.heldout?.reasons.join(' ')).toMatch(/n 9 < 10/);
  });

  it('the held-out quota is spent even when the live held-out stops on budget', async () => {
    // calls: 1 root train, 2 child train, 3 contender heldout, 4 live heldout.
    const { suite } = stubSuite((v) => (soulHasExpr(v, 'Bee') ? 0.9 : 0.5), {
      stoppedBy: (n) => (n === 4 ? 'budget' : 'complete'),
    });
    const { deps, archive } = setup(suite, [rewrite('Bee better.\n')]);
    const res = await runClimb(deps, opts({ generations: 1 }));
    expect(archive.quotaUsed('sage', 'v1')).toBe(1);
    expect(res.heldout).toBeNull();
  });

  it('the held-out quota is spent when the contender held-out stops on budget', async () => {
    const { suite } = stubSuite((v) => (soulHasExpr(v, 'Bee') ? 0.9 : 0.5), {
      stoppedBy: (n) => (n === 3 ? 'budget' : 'complete'),
    });
    const { deps, archive } = setup(suite, [rewrite('Bee better.\n')]);
    await runClimb(deps, opts({ generations: 1 }));
    expect(archive.quotaUsed('sage', 'v1')).toBe(1);
  });

  it('a held-out result for the contender is reused, not re-queried', async () => {
    const { suite, calls } = stubSuite((v) => (soulHasExpr(v, 'Bee') ? 0.9 : 0.5));
    const { deps, archive } = setup(suite, [rewrite('Bee better.\n')]);
    await runClimb(deps, opts({ generations: 1 }));
    const before = calls.filter((c) => c.split === 'heldout').length;
    const again = await runClimb(deps, opts({ generations: 1 }));
    expect(calls.filter((c) => c.split === 'heldout')).toHaveLength(before);
    expect(archive.quotaUsed('sage', 'v1')).toBe(1);
    expect(again.heldout?.wins).toBe(true);
  });

  it('a budget-stopped root evaluation does not set alpha', async () => {
    const { suite } = stubSuite(() => 0.5, { stoppedBy: () => 'budget' });
    const { deps, archive } = setup(suite, [rewrite('x.\n')]);
    const res = await runClimb(deps, opts({ generations: 1 }));
    expect(res.stopReason).toBe('budget');
    expect(archive.eligible('sage', res.contextHash)).toEqual([]);
    expect(archive.latestAlpha(res.rootId, null)).toBeNull();
  });

  it('an exception mid-run records stop=error, rethrows and releases the lock once', async () => {
    const { suite } = stubSuite(() => 0.5);
    let released = 0;
    const { deps, archive } = setup(suite, [rewrite('ok.\n')], {
      acquireLock: async () => ({ release: async () => void released++ }),
      checks: {
        validate: async () => {
          throw new Error('checks exploded');
        },
      },
    });
    const endRun = vi.spyOn(archive, 'endRun');
    await expect(runClimb(deps, opts({ generations: 1 }))).rejects.toThrow('checks exploded');
    expect(released).toBe(1);
    expect(endRun).toHaveBeenCalledTimes(1);
    expect(endRun.mock.calls[0]?.[1]).toBe('error');
  });
});
