import { describe, expect, it } from 'vitest';
import { contract } from '../router';
import {
  EVOLUTION_REFUSAL_CODES,
  EvolutionDiffInputSchema,
  EvolutionMetricsOutputSchema,
  EvolutionRestoreInputSchema,
  EvolutionRestoreOutputSchema,
  EvolutionSendInputSchema,
  EvolutionSendOutputSchema,
  EvolutionStatusOutputSchema,
  EvolutionTreeInputSchema,
  EvolutionTreeOutputSchema,
  EvolutionVariantOutputSchema,
  evolutionRefusalStatus,
} from '../schemas';

// plan 05 Task F2: the `evolution` namespace and its request/response examples.

describe('evolution contract', () => {
  it('mounts the seven routes', () => {
    expect(Object.keys(contract.evolution).sort()).toEqual(
      ['diff', 'metrics', 'restore', 'send', 'status', 'tree', 'variant'].sort(),
    );
  });

  it('send: request and response examples parse', () => {
    expect(EvolutionSendInputSchema.parse({ variantId: '9f2c' })).toEqual({ variantId: '9f2c' });
    expect(EvolutionSendOutputSchema.parse({ candidateId: 'c-mf3' })).toEqual({
      candidateId: 'c-mf3',
    });
  });

  it('restore: a reason and the tab clientId are required, the reason trimmed', () => {
    expect(
      EvolutionRestoreInputSchema.parse({ variantId: 'v', reason: '  back  ', clientId: 'tab' }),
    ).toEqual({ variantId: 'v', reason: 'back', clientId: 'tab' });
    expect(
      EvolutionRestoreInputSchema.safeParse({ variantId: 'v', reason: ' ', clientId: 'tab' })
        .success,
    ).toBe(false);
    expect(EvolutionRestoreInputSchema.safeParse({ variantId: 'v', reason: 'r' }).success).toBe(
      false,
    );
    expect(EvolutionRestoreOutputSchema.parse({ candidateId: 'c', approved: true })).toBeTruthy();
  });

  it('objects are strict on input and output', () => {
    expect(EvolutionSendInputSchema.safeParse({ variantId: 'v', extra: 1 }).success).toBe(false);
    expect(EvolutionSendOutputSchema.safeParse({ candidateId: 'c', extra: 1 }).success).toBe(false);
    expect(EvolutionDiffInputSchema.safeParse({ a: 'x' }).success).toBe(true);
    expect(EvolutionTreeInputSchema.safeParse({ personalityId: 'p', epoch: -1 }).success).toBe(
      false,
    );
  });

  it('tree, status, variant and metrics outputs parse', () => {
    const node = {
      id: 'a',
      parentId: null,
      epoch: 0,
      depth: 0,
      status: 'root',
      reason: null,
      alphaTrain: 0.4,
      alphaHeldout: null,
      children: [],
      op: null,
      promotionState: 'none',
      live: true,
    };
    expect(EvolutionTreeOutputSchema.parse({ nodes: [node] }).nodes).toHaveLength(1);
    expect(
      EvolutionStatusOutputSchema.parse({
        enabled: true,
        liveVariantId: 'a',
        runs: [],
        quota: { used: 1, max: 20 },
      }).enabled,
    ).toBe(true);
    expect(
      EvolutionVariantOutputSchema.safeParse({
        row: {
          id: 'a',
          personalityId: 'p',
          parentId: null,
          epoch: 0,
          origin: 'live',
          status: 'root',
          statusReason: null,
          promotionState: 'none',
          candidateId: null,
          createdAt: 't',
          op: null,
          files: ['SOUL.md'],
        },
        lineage: ['a'],
        latestTrain: null,
        latestHeldout: null,
        costUsd: 0,
        admittedFor: null,
        descriptor: { toolBucket: 0, promptBucket: 0, staticPromptBytes: 10 },
      }).success,
    ).toBe(true);
    expect(
      EvolutionMetricsOutputSchema.safeParse({
        bestHeldout: [{ at: 't', value: 0.5, live: null }],
        costPerGeneration: [{ at: 't', value: 1 }],
        costMedian: 1,
        rollbackRate: null,
        promoted: 0,
        rolledBack: 0,
        admissionRate: 0.25,
        dedupeRate: null,
        quota: [{ suiteVersion: 's', used: 1, max: 20 }],
        winShare: { better: 0, novelty: 0, wins: 0 },
      }).success,
    ).toBe(true);
  });

  it('names the refusal codes the plan lists', () => {
    expect(EVOLUTION_REFUSAL_CODES).toContain('no_heldout_win');
    expect(EVOLUTION_REFUSAL_CODES).toContain('stale');
    expect(EVOLUTION_REFUSAL_CODES).toContain('surface');
  });

  it('gives every refusal code exactly one status: 404 for the not-found family, else 409', () => {
    expect(Object.keys(evolutionRefusalStatus).sort()).toEqual([...EVOLUTION_REFUSAL_CODES].sort());
    expect(evolutionRefusalStatus.not_found).toBe(404);
    expect(evolutionRefusalStatus.no_parent).toBe(404);
    expect(evolutionRefusalStatus.evolution_disabled).toBe(409);
    expect(evolutionRefusalStatus.built_in).toBe(409);
  });
});
