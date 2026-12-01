import { afterEach, describe, expect, it } from 'vitest';
import { type HeldoutEvaluator, runHeldoutStep } from '../heldout-step';
import { PENDING_EVALUATION, SQLiteEvolutionArchive } from '../store';
import type { EvaluationRow, VariantRow } from '../types';

// Plan 05 E4 review: reuse of a stored contender result, and the pending query row.

const T = '2026-12-01T00:00:00.000Z';
const CTX = 'hctx';
const open: SQLiteEvolutionArchive[] = [];
afterEach(() => {
  for (const a of open.splice(0)) a.close();
});

const variant = (id: string, parentId: string | null): VariantRow => ({
  id,
  personalityId: 'sage',
  parentId,
  epoch: 0,
  origin: parentId ? 'mutation' : 'live',
  manifest: {} as VariantRow['manifest'],
  op: null,
  status: parentId ? 'admitted' : 'root',
  statusReason: null,
  toolBucket: 0,
  promptBucket: 0,
  staticPromptBytes: 0,
  runId: null,
  generation: null,
  promotionState: 'none',
  candidateId: null,
  createdAt: T,
});

function evalRow(id: string, variantId: string, mean: number): EvaluationRow {
  return {
    id,
    variantId,
    contextHash: CTX,
    split: 'heldout',
    stage: 'heldout',
    suiteVersion: 'v1',
    n: 10,
    meanScore: mean,
    passes: 9,
    verifiedShare: 1,
    costUsd: 1,
    stoppedBy: 'complete',
    createdAt: T,
  };
}

describe('runHeldoutStep: stored contender result', () => {
  it('reuses it and evaluates live only: no second contender query, quota unchanged', async () => {
    const a = new SQLiteEvolutionArchive(':memory:');
    open.push(a);
    a.insertVariant(variant('live', null));
    a.insertVariant(variant('kid', 'live'));
    a.recordEvaluation(evalRow('e-kid', 'kid', 0.9), []);
    a.recordHeldoutQuery({
      id: 'q1',
      personalityId: 'sage',
      suiteVersion: 'v1',
      variantId: 'kid',
      liveVariantId: 'live',
      evaluationId: 'e-kid',
      wins: false,
      reasons: ['incomplete'],
      createdAt: T,
    });
    const ran: string[] = [];
    let n = 0;
    const ev: HeldoutEvaluator = {
      runCost: 0,
      async run(variantId) {
        ran.push(variantId);
        return {
          suite: { suiteId: 's', version: 'v1', personalityId: 'sage' },
          split: 'heldout',
          scores: [],
          totalCostUsd: 0,
          stoppedBy: 'complete',
        };
      },
      record(variantId) {
        const row = evalRow(`e-new-${n++}`, variantId, 0.5);
        a.recordEvaluation(row, []);
        return row;
      },
    };
    const kid = { ...variant('kid', 'live'), alpha: 0.9, children: 0 };
    const results = await runHeldoutStep({
      archive: a,
      blobs: {} as never,
      ev,
      personalityId: 'sage',
      suiteVersion: 'v1',
      heldoutCtx: CTX,
      liveId: 'live',
      liveFiles: {},
      contenders: [kid],
      gate: { minDelta: 0.03, minVerifiedShare: 0, maxCostRatio: 1.25 },
      perRun: 2,
      maxPerVersion: 10,
      maxCostUsdPerRun: 100,
      aborted: () => false,
      newId: () => 'unused',
      now: () => T,
    });
    expect(ran).toEqual(['live']);
    expect(a.quotaUsed('sage', 'v1')).toBe(1);
    expect(results[0]).toMatchObject({ variantId: 'kid', candidateMean: 0.9, liveMean: 0.5 });
    // The earlier row now carries the verdict.
    expect(a.latestHeldout('kid', CTX, 'v1')?.query).toMatchObject({
      id: 'q1',
      evaluationId: 'e-kid',
    });
    expect(PENDING_EVALUATION).toBe('');
  });
});
