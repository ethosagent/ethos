import { describe, expect, it } from 'vitest';
import { SQLiteEvolutionArchive } from '../store';
import type { EvaluationRow, VariantRow } from '../types';

const T = '2026-12-01T00:00:00.000Z';
function row(id: string, over: Partial<VariantRow> = {}): VariantRow {
  return {
    id,
    personalityId: 'sage',
    parentId: null,
    epoch: 0,
    origin: 'live',
    manifest: { 'SOUL.md': `h-${id}`, 'toolset.yaml': null, 'config.yaml': null },
    op: null,
    status: 'root',
    statusReason: null,
    toolBucket: 0,
    promptBucket: 0,
    staticPromptBytes: 1,
    runId: null,
    generation: null,
    promotionState: 'none',
    candidateId: null,
    createdAt: T,
    ...over,
  };
}
const ev = (id: string, variantId: string, mean: number): EvaluationRow => ({
  id,
  variantId,
  contextHash: 'c',
  split: 'heldout',
  stage: 'heldout',
  suiteVersion: 's1',
  n: 3,
  meanScore: mean,
  passes: 1,
  verifiedShare: 0,
  costUsd: 0.1,
  stoppedBy: 'complete',
  createdAt: T,
});

describe('SQLiteEvolutionArchive.metricsInput / runs', () => {
  it('joins held-out queries to the contender and live scores, and sums generation cost', () => {
    const a = new SQLiteEvolutionArchive(':memory:', { now: () => T });
    a.insertVariant(row('root'));
    a.insertVariant(row('kid', { parentId: 'root', origin: 'mutation', status: 'admitted' }));
    a.recordEvaluation(ev('e-live', 'root', 0.5), []);
    a.recordEvaluation(ev('e-kid', 'kid', 0.8), []);
    a.recordHeldoutQuery({
      id: 'q1',
      personalityId: 'sage',
      suiteVersion: 's1',
      variantId: 'kid',
      liveVariantId: 'root',
      evaluationId: 'e-kid',
      wins: true,
      reasons: [],
      createdAt: T,
    });
    a.startRun({
      id: 'r1',
      personalityId: 'sage',
      epochRootId: 'root',
      contextHash: 'c',
      seed: 1,
      configJson: '{}',
      startedAt: T,
    });
    a.startGeneration({ runId: 'r1', n: 1, parentIds: ['root'], startedAt: T });
    a.endGeneration('r1', 1, {
      children: 1,
      admitted: 1,
      costUsd: 1,
      mutatorCostUsd: 0.5,
      endedAt: T,
    });
    a.endRun('r1', 'generations', 1.5);

    const m = a.metricsInput('sage');
    expect(m.heldout).toEqual([
      {
        queryId: 'q1',
        variantId: 'kid',
        suiteVersion: 's1',
        wins: true,
        createdAt: T,
        contender: 0.8,
        live: 0.5,
      },
    ]);
    expect(m.generations).toEqual([{ runId: 'r1', n: 1, costUsd: 1.5, startedAt: T }]);
    expect(m.variants.map((v) => v.id).sort()).toEqual(['kid', 'root']);
    expect(a.metricsInput('other')).toEqual({ variants: [], generations: [], heldout: [] });
    expect(a.runs('sage')).toEqual([
      {
        id: 'r1',
        epochRootId: 'root',
        startedAt: T,
        endedAt: T,
        stopReason: 'generations',
        costUsd: 1.5,
      },
    ]);
    a.close();
  });
});
