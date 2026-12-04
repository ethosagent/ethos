import type { EvolutionTreeNode } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import {
  canSend,
  evolveSwitchState,
  heldoutScorecard,
  metricsStrip,
  nodeBadge,
  refusalMessage,
  restorableIds,
  scoreChips,
  togglePersonality,
  variantIdOfCandidate,
} from '../evolution';

const node = (over: Partial<EvolutionTreeNode>): EvolutionTreeNode => ({
  id: 'n',
  parentId: null,
  epoch: 0,
  depth: 0,
  status: 'admitted',
  reason: null,
  alphaTrain: 0.5,
  alphaHeldout: null,
  children: [],
  op: null,
  promotionState: 'none',
  live: false,
  ...over,
});

describe('nodeBadge', () => {
  it('pairs every state with an icon and a word', () => {
    expect(nodeBadge(node({ live: true }))).toEqual({ icon: '✓', word: 'live', tone: 'ok' });
    expect(nodeBadge(node({ status: 'root' }))).toMatchObject({ icon: '·', word: 'root' });
    expect(nodeBadge(node({ status: 'rejected', reason: 'smoke' }))).toMatchObject({
      icon: '✗',
      word: 'failed smoke',
    });
    expect(nodeBadge(node({ status: 'rejected' }))).toMatchObject({
      word: 'rejected',
      tone: 'bad',
    });
    expect(nodeBadge(node({ status: 'deferred' }))).toMatchObject({ icon: '⏳' });
  });
  it('a promotion outcome wins over the admission status', () => {
    expect(nodeBadge(node({ promotionState: 'pending' }))).toMatchObject({
      word: 'in inbox',
      tone: 'wait',
    });
    expect(nodeBadge(node({ promotionState: 'rolled_back' }))).toMatchObject({
      word: 'rolled back',
      tone: 'bad',
    });
    expect(nodeBadge(node({ promotionState: 'promoted' }))).toMatchObject({
      word: 'promoted',
      tone: 'ok',
    });
  });
});

describe('scoreChips', () => {
  it('shows a dash for a missing score', () => {
    expect(scoreChips({ alphaTrain: 0.625, alphaHeldout: null })).toEqual({
      train: 'train 0.63',
      heldout: 'held-out —',
    });
  });
});

describe('restorableIds', () => {
  const nodes = [
    node({ id: 'root', status: 'root', alphaTrain: 0.4 }),
    node({ id: 'mid', parentId: 'root', status: 'admitted', promotionState: 'promoted' }),
    node({ id: 'live', parentId: 'mid', status: 'admitted', live: true }),
    node({ id: 'side', parentId: 'root', status: 'admitted' }),
    node({ id: 'bad', parentId: 'root', status: 'rejected' }),
    node({ id: 'queued', parentId: 'root', status: 'admitted', promotionState: 'pending' }),
  ];
  it('is the live lineage, roots and previously promoted, minus live, rejected and pending', () => {
    expect([...restorableIds(nodes)].sort()).toEqual(['mid', 'root']);
  });
});

describe('canSend', () => {
  it('needs an admitted variant with a held-out score and no promotion in flight', () => {
    expect(canSend({ status: 'admitted', alphaHeldout: 0.7, promotionState: 'none' })).toBe(true);
    expect(canSend({ status: 'admitted', alphaHeldout: null, promotionState: 'none' })).toBe(false);
    expect(canSend({ status: 'admitted', alphaHeldout: 0.7, promotionState: 'pending' })).toBe(
      false,
    );
    expect(canSend({ status: 'rejected', alphaHeldout: 0.7, promotionState: 'none' })).toBe(false);
  });
});

describe('refusalMessage', () => {
  it('turns the 409 body into a sentence with the reasons', () => {
    const err = {
      message: 'x',
      data: { code: 'no_heldout_win', reasons: ['mean delta 0.01 < 0.03'] },
    };
    expect(refusalMessage(err)).toBe(
      'No recorded held-out win for this variant under the current suite. mean delta 0.01 < 0.03',
    );
  });
  it('falls back to the message for anything else', () => {
    expect(refusalMessage(new Error('boom'))).toBe('boom');
    expect(refusalMessage({ data: { code: 'made_up' } })).toBe('The request failed.');
  });
});

describe('metricsStrip', () => {
  it('formats the plan metrics with their targets', () => {
    const strip = metricsStrip({
      bestHeldout: [{ value: 0.5 }, { value: 0.71 }],
      costMedian: 0.43,
      promoted: 4,
      rolledBack: 1,
      rollbackRate: 0.25,
      admissionRate: 0.2,
      quota: [{ suiteVersion: 's', used: 3, max: 20 }],
      winShare: { better: 2, novelty: 1, wins: 3 },
    });
    expect(strip.map((s) => s.value)).toEqual([
      '0.71',
      '$0.43 median',
      '1 of 4 (25%)',
      '20%',
      '3/20',
      '2 better · 1 novelty',
    ]);
  });
  it('shows dashes with no data', () => {
    const strip = metricsStrip({
      bestHeldout: [],
      costMedian: null,
      promoted: 0,
      rolledBack: 0,
      rollbackRate: null,
      admissionRate: null,
      quota: [],
      winShare: { better: 0, novelty: 0, wins: 0 },
    });
    expect(strip.slice(0, 4).map((s) => s.value)).toEqual(['—', '—', '—', '—']);
    expect(strip[4]?.value).toBe('0 used');
  });
});

describe('variant candidates', () => {
  it('reads the variant id from the server view, else from the evidence ref', () => {
    const base = {
      evidence: { sessionIds: [], taskIds: [], digest: null, ref: 'evolution:run1:abc123' },
    };
    expect(
      variantIdOfCandidate({
        ...base,
        variant: { variantId: 'v9', baseVariantId: null, heldout: null },
      }),
    ).toBe('v9');
    expect(variantIdOfCandidate({ ...base, variant: null })).toBe('abc123');
    expect(
      variantIdOfCandidate({
        evidence: { ...base.evidence, ref: 'restore:def456' },
        variant: null,
      }),
    ).toBe('def456');
    expect(
      variantIdOfCandidate({ evidence: { ...base.evidence, ref: 'nope' }, variant: null }),
    ).toBeNull();
  });
  it('builds the held-out scorecard, none for a restore', () => {
    expect(heldoutScorecard(null)).toBeNull();
    expect(
      heldoutScorecard({ contender: 0.8, live: 0.5, n: 12, verifiedShare: 0.7, costPerPass: 0.02 }),
    ).toEqual([
      { label: 'Contender', value: '0.80' },
      { label: 'Live', value: '0.50' },
      { label: 'Held-out tasks', value: '12' },
      { label: 'Verified share', value: '70%' },
      { label: 'Cost per pass', value: '$0.020' },
    ]);
  });
});

describe('evolve switch', () => {
  it('adds and removes an id, always writing the whole list', () => {
    expect(togglePersonality(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(togglePersonality(['a', 'b'], 'a', false)).toEqual(['b']);
    expect(togglePersonality(['a', 'a'], 'a', true)).toEqual(['a']);
    expect(togglePersonality([], 'a', false)).toEqual([]);
  });
  it('an absent list is off; a built-in is disabled and never checked', () => {
    const base = { id: 'coder', builtin: false, globallyEnabled: true };
    expect(evolveSwitchState({ ...base, personalities: undefined })).toEqual({
      checked: false,
      disabled: false,
      note: null,
    });
    expect(evolveSwitchState({ ...base, personalities: ['coder'] }).checked).toBe(true);
    expect(evolveSwitchState({ ...base, personalities: ['coder'], builtin: true })).toMatchObject({
      checked: false,
      disabled: true,
    });
  });
  it('points at Settings when evolution is globally off', () => {
    expect(
      evolveSwitchState({ id: 'c', builtin: false, personalities: [], globallyEnabled: false })
        .note,
    ).toContain('Settings');
  });
});
