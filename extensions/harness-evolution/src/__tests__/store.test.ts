import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EVOLUTION_DB_RELATIVE, SQLiteEvolutionArchive } from '../store';
import type {
  EvaluationRow,
  HeldoutQueryRow,
  TaskScoreRow,
  VariantRow,
  VariantStatus,
} from '../types';

const CTX = 'ctx-1';
const open: SQLiteEvolutionArchive[] = [];
function archive(path = ':memory:'): SQLiteEvolutionArchive {
  const a = new SQLiteEvolutionArchive(path);
  open.push(a);
  return a;
}
afterEach(() => {
  for (const a of open.splice(0)) {
    try {
      a.close();
    } catch (err) {
      // Already closed by the test body.
      void err;
    }
  }
});

let seq = 0;
function variant(id: string, over: Partial<VariantRow> = {}): VariantRow {
  seq++;
  return {
    id,
    personalityId: 'sage',
    parentId: null,
    epoch: 0,
    origin: 'live',
    manifest: { 'SOUL.md': `h-${id}`, 'toolset.yaml': null, 'config.yaml': 'c' },
    op: null,
    status: 'root',
    statusReason: null,
    toolBucket: 0,
    promptBucket: 0,
    staticPromptBytes: 10,
    runId: null,
    generation: null,
    promotionState: 'none',
    candidateId: null,
    // Same timestamp on purpose: ordering must fall back to rowid.
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}
function evaluation(
  variantId: string,
  mean: number,
  over: Partial<EvaluationRow> = {},
): EvaluationRow {
  seq++;
  return {
    id: `e${seq}`,
    variantId,
    contextHash: CTX,
    split: 'train',
    stage: 'full',
    suiteVersion: 'v1',
    n: 2,
    meanScore: mean,
    passes: 1,
    verifiedShare: 0,
    costUsd: 0.1,
    stoppedBy: 'complete',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}
const score = (taskId: string, s: number, feedback: string | null = null): TaskScoreRow => ({
  taskId,
  score: s,
  passed: s >= 0.5,
  verified: false,
  method: 'exact',
  costUsd: 0.01,
  flags: [],
  feedback,
});
function child(id: string, parentId: string, status: VariantStatus, reason: string | null = null) {
  return variant(id, {
    parentId,
    origin: 'mutation',
    status,
    statusReason: reason,
    op: {
      kind: 'skill.remove',
      file: 'skills/a.md',
      rationale: 'r',
    },
  });
}

describe('SQLiteEvolutionArchive schema and durability', () => {
  it('durability posture FULL', () => {
    // NOT a candidate for NORMAL (.claude/rules/sqlite-durability.md): an evaluation row is
    // paid-for spend and nothing recomputes it for free. Asserted on the opened connection.
    const a = archive();
    expect(a.database.pragma('synchronous')).toEqual([{ synchronous: 2 }]);
    expect(a.database.pragma('foreign_keys')).toEqual([{ foreign_keys: 1 }]);
  });

  it('STRICT tables', () => {
    const a = archive();
    const rows = a.database
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ name: string; sql: string }>;
    const names = rows.map((r) => r.name).sort();
    expect(names).toEqual(
      [
        'clade_counts',
        'evaluations',
        'generations',
        'heldout_queries',
        'live_pointer',
        'runs',
        'task_scores',
        'variants',
      ].sort(),
    );
    for (const r of rows) expect(r.sql, r.name).toMatch(/\)\s*STRICT/i);
  });

  it('uses WAL on a file and the plan path constant', () => {
    expect(EVOLUTION_DB_RELATIVE).toBe('learning/evolution/archive.db');
    const dir = mkdtempSync(join(tmpdir(), 'evo-archive-'));
    try {
      const a = archive(join(dir, 'archive.db'));
      expect(a.database.pragma('journal_mode')).toEqual([{ journal_mode: 'wal' }]);
    } finally {
      for (const x of open.splice(0)) x.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('variants', () => {
  it('insertVariant is idempotent by id', () => {
    const a = archive();
    expect(a.insertVariant(variant('r1'))).toEqual({ inserted: true });
    expect(a.insertVariant(variant('r1', { statusReason: 'changed' }))).toEqual({
      inserted: false,
    });
    expect(a.getVariant('r1')?.statusReason).toBeNull();
    expect(a.getVariant('nope')).toBeNull();
  });

  it('invalid status throws instead of being ignored', () => {
    const a = archive();
    expect(() => a.insertVariant(variant('bad', { status: 'bogus' as VariantStatus }))).toThrow();
    expect(a.getVariant('bad')).toBeNull();
  });

  it('self-parent row does not loop the clade_counts walk', () => {
    const a = archive();
    a.insertVariant(variant('s', { parentId: 's', status: 'admitted' }));
    const n = a.database
      .prepare('SELECT descendants FROM clade_counts WHERE variant_id = ?')
      .get('s');
    expect(n).toEqual({ descendants: 1 });
  });

  it('a corrupted manifest or op row raises on read', () => {
    const a = archive();
    a.insertVariant(variant('r1'));
    a.insertVariant(child('c1', 'r1', 'admitted'));
    const set = (col: string, val: string, id: string) =>
      a.database.prepare(`UPDATE variants SET ${col} = ? WHERE id = ?`).run(val, id);
    set('manifest_json', JSON.stringify({ 'mcp.yaml': 'x' }), 'r1');
    expect(() => a.getVariant('r1')).toThrow(/path/);
    set('manifest_json', '{"__proto__":"x"}', 'r1');
    expect(() => a.getVariant('r1')).toThrow();
    for (const bad of [
      { kind: 'skill.remove', file: 5, rationale: 'r' },
      { kind: 'skill.remove', file: 'mcp.yaml', rationale: 'r' },
      { kind: 'toolset.remove', tools: 'x', rationale: 'r' },
      { kind: 'expression.rewrite', rationale: 'r' },
      { kind: 'config.set', key: 'model', value: 'x', rationale: 'r' },
      { kind: 'skill.create', file: 'skills/a.md', rationale: 'r' },
    ]) {
      set('op_json', JSON.stringify(bad), 'c1');
      expect(() => a.getVariant('c1'), JSON.stringify(bad)).toThrow();
    }
  });

  it('round-trips manifest and op as JSON', () => {
    const a = archive();
    a.insertVariant(variant('r1'));
    a.insertVariant(child('c1', 'r1', 'admitted', 'better'));
    const row = a.getVariant('c1');
    expect(row?.op).toEqual({ kind: 'skill.remove', file: 'skills/a.md', rationale: 'r' });
    expect(row?.manifest['SOUL.md']).toBe('h-c1');
    expect(a.getVariant('r1')?.op).toBeNull();
  });

  it('variants() orders by created_at then rowid and filters', () => {
    const a = archive();
    a.insertVariant(variant('b'));
    a.insertVariant(variant('a'));
    a.insertVariant(child('c', 'a', 'rejected'));
    expect(a.variants('sage').map((v) => v.id)).toEqual(['b', 'a', 'c']);
    expect(a.variants('sage', { status: ['rejected'] }).map((v) => v.id)).toEqual(['c']);
    expect(a.variants('sage', { epoch: 1 })).toEqual([]);
    expect(a.variants('other')).toEqual([]);
  });

  it('lineage runs root to id', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('m', 'r', 'admitted'));
    a.insertVariant(child('l', 'm', 'admitted'));
    expect(a.lineage('l').map((v) => v.id)).toEqual(['r', 'm', 'l']);
    expect(a.lineage('missing')).toEqual([]);
  });

  it('ancestorIds runs root to id in one query and is empty for an unknown id', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('m', 'r', 'admitted'));
    a.insertVariant(child('l', 'm', 'admitted'));
    expect(a.ancestorIds('l')).toEqual(['r', 'm', 'l']);
    expect(a.ancestorIds('missing')).toEqual([]);
  });

  it("latestAlphas returns each variant's newest complete train alpha", () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c', 'r', 'admitted'));
    a.recordEvaluation(evaluation('r', 0.2), [score('t1', 0.2)]);
    a.recordEvaluation(evaluation('r', 0.4), [score('t1', 0.4)]);
    a.recordEvaluation(evaluation('c', 0.9, { stoppedBy: 'budget' }), [score('t1', 0.9)]);
    const alphas = a.latestAlphas('sage');
    expect(alphas.get('r')).toBe(0.4);
    expect(alphas.has('c')).toBe(false);
    expect(alphas.get('r')).toBe(a.latestAlpha('r', null)?.alpha);
  });

  it('variantsByPrefix is a literal prefix, bounded and scoped', () => {
    const a = archive();
    a.insertVariant(variant('abc123'));
    a.insertVariant(variant('abc456'));
    a.insertVariant(variant('x*1', { personalityId: 'other' }));
    expect(a.variantsByPrefix('abc').map((v) => v.id)).toEqual(['abc123', 'abc456']);
    expect(a.variantsByPrefix('abc', ['sage'], 1)).toHaveLength(1);
    expect(a.variantsByPrefix('abc', ['other'])).toEqual([]);
    expect(a.variantsByPrefix('x*')).toHaveLength(1);
    expect(a.variantsByPrefix('*')).toEqual([]);
  });

  it('clade_counts maintained on insert', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('m', 'r', 'admitted'));
    a.insertVariant(child('x', 'm', 'rejected'));
    a.insertVariant(child('l', 'm', 'admitted'));
    a.insertVariant(child('l', 'm', 'admitted')); // duplicate: no double count
    const counts = a.database
      .prepare(
        'SELECT variant_id, descendants, admitted_descendants FROM clade_counts ORDER BY variant_id',
      )
      .all();
    expect(counts).toEqual([
      { variant_id: 'm', descendants: 2, admitted_descendants: 1 },
      { variant_id: 'r', descendants: 3, admitted_descendants: 2 },
    ]);
  });

  it('setPromotionState updates and records the candidate', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.setPromotionState('r', 'pending', 'cand-1');
    expect(a.getVariant('r')?.promotionState).toBe('pending');
    expect(a.getVariant('r')?.candidateId).toBe('cand-1');
  });

  it('live_pointer upsert', () => {
    const a = archive();
    expect(a.live('sage')).toBeNull();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c', 'r', 'admitted'));
    a.setLive('sage', 'r', 't1');
    a.setLive('sage', 'c', 't2');
    expect(a.live('sage')).toBe('c');
    expect(a.live('other')).toBeNull();
  });
});

describe('evaluations', () => {
  it('eligible(ctx) returns admitted rows of that context only, ORDER BY created_at, rowid', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c1', 'r', 'admitted'));
    a.insertVariant(child('c2', 'r', 'admitted'));
    a.insertVariant(child('rej', 'r', 'rejected'));
    a.insertVariant(child('other-ctx', 'r', 'admitted'));
    for (const [id, m] of [
      ['r', 0.3],
      ['c2', 0.6],
      ['c1', 0.5],
      ['rej', 0.9],
    ] as const) {
      a.recordEvaluation(evaluation(id, m), [score('t1', m)]);
    }
    a.recordEvaluation(evaluation('other-ctx', 0.8, { contextHash: 'ctx-2' }), [score('t1', 0.8)]);
    const rows = a.eligible('sage', CTX);
    expect(rows.map((r) => [r.id, r.alpha])).toEqual([
      ['r', 0.3],
      ['c1', 0.5],
      ['c2', 0.6],
    ]);
    expect(a.eligible('sage', 'ctx-2').map((r) => r.id)).toEqual(['other-ctx']);
  });

  it('eligible uses the latest train evaluation of a context (reanchor wins)', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.recordEvaluation(evaluation('r', 0.3, { createdAt: '2026-12-01T00:00:00.000Z' }), []);
    a.recordEvaluation(
      evaluation('r', 0.4, { stage: 'reanchor', createdAt: '2026-12-02T00:00:00.000Z' }),
      [],
    );
    a.recordEvaluation(
      evaluation('r', 0.99, { stage: 'smoke', createdAt: '2026-12-03T00:00:00.000Z' }),
      [],
    );
    a.recordEvaluation(
      evaluation('r', 0.99, {
        split: 'heldout',
        stage: 'heldout',
        createdAt: '2026-12-04T00:00:00.000Z',
      }),
      [],
    );
    expect(a.eligible('sage', CTX)[0]?.alpha).toBe(0.4);
  });

  it('childCounts counts valid children', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('ok1', 'r', 'admitted'));
    a.insertVariant(child('ok2', 'r', 'rejected', 'worse'));
    a.insertVariant(child('smoke', 'r', 'rejected', 'smoke'));
    a.insertVariant(child('bad', 'r', 'invalid', 'surface:path'));
    a.insertVariant(child('def', 'r', 'deferred'));
    expect(a.childCounts('sage').get('r')).toBe(2);
    a.recordEvaluation(evaluation('r', 0.2), []);
    expect(a.eligible('sage', CTX)[0]?.children).toBe(2);
  });

  it('R2 heldout feedback refused', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    const e = evaluation('r', 0.5, { split: 'heldout', stage: 'heldout' });
    expect(() => a.recordEvaluation(e, [score('t1', 1, 'leaked text')])).toThrow(/heldout/i);
    // Nothing was written (one transaction).
    expect(a.latestEvaluation('r', CTX, 'heldout')).toBeNull();
    a.recordEvaluation(e, [score('t1', 1, null)]);
    expect(a.latestEvaluation('r', CTX, 'heldout')?.scores[0]?.feedback).toBeNull();
  });

  it('recordEvaluation is one transaction and latestEvaluation returns scores in task order', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    const bad = [score('t1', 0.5), { ...score('t2', 0.5), score: 7 }];
    expect(() => a.recordEvaluation(evaluation('r', 0.5), bad)).toThrow();
    expect(a.latestEvaluation('r', CTX, 'train')).toBeNull();
    a.recordEvaluation(evaluation('r', 0.5), [score('t2', 0.2, 'fb'), score('t1', 0.8)]);
    const latest = a.latestEvaluation('r', CTX, 'train');
    expect(latest?.scores.map((s) => s.taskId)).toEqual(['t1', 't2']);
    expect(latest?.scores[1]).toMatchObject({ feedback: 'fb', passed: false, flags: [] });
  });
});

describe('recentOps', () => {
  it('lists children newest first with outcome and delta vs parent', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.recordEvaluation(evaluation('r', 0.3), []);
    a.insertVariant(child('c1', 'r', 'admitted', 'better'));
    a.insertVariant(child('c2', 'r', 'rejected', 'smoke'));
    a.recordEvaluation(evaluation('c1', 0.5), []);
    const ops = a.recentOps('r', 5);
    expect(ops.map((o) => [o.status, o.reason])).toEqual([
      ['rejected', 'smoke'],
      ['admitted', 'better'],
    ]);
    expect(ops[0]?.delta).toBeNull();
    expect(ops[1]?.delta).toBeCloseTo(0.2);
    expect(a.recentOps('r', 1)).toHaveLength(1);
  });
});

describe('best', () => {
  it('returns the highest train alpha of the context, earliest on ties', () => {
    const a = archive();
    expect(a.best('sage', CTX)).toBeNull();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c1', 'r', 'admitted'));
    a.insertVariant(child('c2', 'r', 'admitted'));
    a.recordEvaluation(evaluation('r', 0.3), []);
    a.recordEvaluation(evaluation('c1', 0.7), []);
    a.recordEvaluation(evaluation('c2', 0.7), []);
    expect(a.best('sage', CTX)?.id).toBe('c1');
    expect(a.best('sage', 'ctx-x')).toBeNull();
  });
});

describe('held-out quota', () => {
  const q = (id: string, suiteVersion = 'v1'): HeldoutQueryRow => ({
    id,
    personalityId: 'sage',
    suiteVersion,
    variantId: 'c',
    liveVariantId: 'r',
    evaluationId: 'e',
    wins: false,
    reasons: ['n<10'],
    createdAt: '2026-12-01T00:00:00.000Z',
  });

  it('recordHeldoutQuery and quotaUsed(personality, suiteVersion)', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c', 'r', 'admitted'));
    const e = evaluation('c', 0.5, { split: 'heldout', stage: 'heldout' });
    a.recordEvaluation(e, []);
    expect(a.quotaUsed('sage', 'v1')).toBe(0);
    a.recordHeldoutQuery({ ...q('q1'), evaluationId: e.id });
    a.recordHeldoutQuery({ ...q('q2'), evaluationId: e.id });
    a.recordHeldoutQuery({ ...q('q3', 'v2'), evaluationId: e.id });
    expect(a.quotaUsed('sage', 'v1')).toBe(2);
    expect(a.quotaUsed('sage', 'v2')).toBe(1);
    expect(a.quotaUsed('other', 'v1')).toBe(0);
  });

  it('recordHeldoutQuery refuses a duplicate id instead of overwriting', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    a.insertVariant(child('c', 'r', 'admitted'));
    a.recordHeldoutQuery(q('q1'));
    expect(() => a.recordHeldoutQuery(q('q1'))).toThrow();
    expect(a.quotaUsed('sage', 'v1')).toBe(1);
  });
});

describe('runs and generations', () => {
  it('start and end bookkeeping, FK to runs enforced', () => {
    const a = archive();
    a.insertVariant(variant('r'));
    expect(() =>
      a.startGeneration({ runId: 'nope', n: 1, parentIds: ['r'], startedAt: 't' }),
    ).toThrow();
    a.startRun({
      id: 'run1',
      personalityId: 'sage',
      epochRootId: 'r',
      contextHash: CTX,
      seed: 7,
      configJson: '{}',
      startedAt: 't0',
    });
    a.startGeneration({ runId: 'run1', n: 1, parentIds: ['r'], startedAt: 't1' });
    a.endGeneration('run1', 1, {
      children: 2,
      admitted: 1,
      costUsd: 0.5,
      mutatorCostUsd: 0.1,
      endedAt: 't2',
    });
    a.endRun('run1', 'patience', 0.6);
    const run = a.database
      .prepare('SELECT stop_reason, cost_usd, ended_at FROM runs WHERE id = ?')
      .get('run1');
    expect(run).toMatchObject({ stop_reason: 'patience', cost_usd: 0.6 });
    const gen = a.database.prepare('SELECT children, admitted, parent_ids FROM generations').get();
    expect(gen).toMatchObject({ children: 2, admitted: 1, parent_ids: '["r"]' });
    expect(() => a.endRun('run1', 'bogus' as never, 0)).toThrow();
  });
});
