import { describe, expect, it } from 'vitest';
import {
  applyReversals,
  CLEAR_OUTCOME_MIN_CONFIDENCE,
  CONFLICT_FLOOR,
  labelSession,
  labelTurns,
} from '../labeller';
import { labelId } from '../store';
import type { OutcomeLabel, OutcomeSource } from '../types';

const IDS = ['t0', 't1', 't2', 't3'];
const T0 = '2026-12-01T10:00:00.000Z';

function lab(
  source: OutcomeSource,
  messageId: string | null,
  polarity: 'success' | 'failure',
  confidence: number,
  over: Partial<OutcomeLabel> = {},
): OutcomeLabel {
  const base = {
    source,
    sessionId: 's1',
    messageId,
    polarity,
    confidence,
    evidence: 'x',
    observedAt: T0,
    ...over,
  };
  return {
    sessionKey: 'cli:proj',
    personalityId: 'sage',
    labelledAt: '2026-12-02T03:00:00.000Z',
    reversed: false,
    ...base,
    id: over.id ?? labelId(base),
  };
}
const correction = (m: string) => lab('correction', m, 'failure', 0.7, { correctionKey: 'k1' });
const approval = (m: string) => lab('approval', m, 'success', 0.7);
const reversal = (m: string) => lab('reversal', m, 'success', 0.8);
const feedback = (m: string, polarity: 'success' | 'failure', over: Partial<OutcomeLabel> = {}) =>
  lab('user_feedback', m, polarity, 1, over);
const turnOf = (labels: readonly OutcomeLabel[], id: string) =>
  labelTurns(labels, IDS).find((t) => t.messageId === id);
const reversedOf = (out: readonly OutcomeLabel[], c: OutcomeLabel) =>
  out.find((l) => l.id === c.id)?.reversed;

describe('labelTurns', () => {
  it('R1 reversal neutralises the prior correction', () => {
    const c = correction('t1');
    const labels = [c, reversal('t2')];
    const reversed = applyReversals(labels, IDS);
    expect(reversedOf(reversed, c)).toBe(true);
    expect(labels[0]?.reversed).toBe(false); // input not mutated
    const turns = labelTurns(labels, IDS);
    expect(turnOf(labels, 't1')?.outcome).toBe('unclear');
    expect(turnOf(labels, 't2')?.outcome).toBe('unclear');
    expect(labelTurns(reversed, IDS)).toEqual(turns);
  });

  it('R1 thumbs-up after correction wins', () => {
    const c = correction('t1');
    const labels = [c, feedback('t1', 'success')];
    expect(turnOf(labels, 't1')).toMatchObject({ outcome: 'success', confidence: 0.95 });
    expect(reversedOf(applyReversals(labels, IDS), c)).toBe(true);
    const down = [c, feedback('t1', 'failure')];
    expect(reversedOf(applyReversals(down, IDS), c)).toBe(false);
  });

  it('latest feedback decides', () => {
    const labels = [
      feedback('t1', 'success', { observedAt: T0 }),
      feedback('t1', 'failure', { observedAt: '2026-12-01T10:05:00.000Z' }),
    ];
    expect(turnOf(labels, 't1')).toMatchObject({ outcome: 'failure', confidence: 0.95 });
  });

  it('K3 feedback ties break on id, not input order', () => {
    const a = feedback('t1', 'success', { id: 'a' });
    const b = feedback('t1', 'failure', { id: 'b' });
    expect(turnOf([a, b], 't1')?.outcome).toBe('failure');
    expect(turnOf([b, a], 't1')?.outcome).toBe('failure');
  });

  it.each([
    [
      'conflicting signals are mixed (R2)',
      [lab('tool_error', 't1', 'failure', 0.5), approval('t1')],
      'mixed',
      0.7,
    ],
    [
      '"No, thanks" style correction + approval is mixed',
      [correction('t1'), approval('t1')],
      'mixed',
      0.7,
    ],
    ['weak signal alone is unclear', [lab('tool_error', 't1', 'failure', 0.5)], 'unclear', 0.5],
    [
      'clear failure wins at its max',
      [lab('tool_error', 't1', 'failure', 0.4), correction('t1')],
      'failure',
      0.7,
    ],
    ['0.7 is clear (>=)', [lab('approval', 't1', 'success', 0.7)], 'success', 0.7],
    ['just under 0.7 is unclear', [lab('approval', 't1', 'success', 0.69)], 'unclear', 0.69],
    [
      '0.5 vs 0.5 conflict is mixed (>=)',
      [lab('retry', 't1', 'failure', 0.5), lab('approval', 't1', 'success', 0.5)],
      'mixed',
      0.5,
    ],
    [
      'just under 0.5 vs 0.9 is clear',
      [lab('retry', 't1', 'failure', 0.49), lab('approval', 't1', 'success', 0.9)],
      'success',
      0.9,
    ],
    ['a correction on the first turn counts', [correction('t0')], 'failure', 0.7],
  ] as const)('%s', (_name, labels, outcome, confidence) => {
    const id = labels[0]?.messageId ?? 't1';
    expect(turnOf(labels, id)).toMatchObject({ outcome, confidence });
  });

  it('returns one outcome per user message in order, ignoring unknown ids', () => {
    const turns = labelTurns([approval('zz'), lab('goal_verdict', null, 'success', 0.9)], IDS);
    expect(turns.map((t) => t.messageId)).toEqual(IDS);
    expect(turns.every((t) => t.outcome === 'unclear')).toBe(true);
  });
});

describe('applyReversals', () => {
  it('targets only the nearest preceding turn with a correction', () => {
    const c1 = correction('t1');
    const c2 = correction('t2');
    const out = applyReversals([c1, c2, reversal('t3')], IDS);
    expect(reversedOf(out, c1)).toBe(false);
    expect(reversedOf(out, c2)).toBe(true);
  });

  it('K5 searches back past uncorrected turns to the nearest corrected one', () => {
    const c = correction('t1');
    expect(reversedOf(applyReversals([c, reversal('t3')], IDS), c)).toBe(true);
  });

  it('K5 a reversal in the same turn as a correction does not neutralise it', () => {
    const c = correction('t1');
    expect(reversedOf(applyReversals([c, reversal('t1')], IDS), c)).toBe(false);
  });

  it('does nothing when no earlier correction exists', () => {
    expect(applyReversals([reversal('t1')], IDS).every((l) => !l.reversed)).toBe(true);
  });

  it('keeps references of unchanged labels and is idempotent', () => {
    const a = approval('t1');
    const c = correction('t1');
    const once = applyReversals([a, c, reversal('t2')], IDS);
    expect(once[0]).toBe(a);
    expect(applyReversals(once, IDS)).toEqual(once);
  });
});

describe('labelSession', () => {
  const outcomeOf = (labels: OutcomeLabel[]) => labelSession(labelTurns(labels, IDS), []);

  it.each([
    ['R2 recovered session', [correction('t1'), approval('t2')], 'recovered', 0.7],
    [
      'R2 conflicting turn makes the session mixed',
      [lab('tool_error', 't1', 'failure', 0.5), approval('t1')],
      'mixed',
      0.7,
    ],
    ['all failures', [correction('t1'), correction('t2')], 'failure', 0.7],
    ['all successes', [approval('t1'), approval('t2')], 'success', 0.7],
    ['success then failure is mixed', [approval('t1'), correction('t2')], 'mixed', 0.7],
    [
      'K2 failure, success, failure is mixed',
      [correction('t1'), approval('t2'), correction('t3')],
      'mixed',
      0.7,
    ],
    ['no clear turn is unclear', [], 'unclear', 0],
  ] as const)('%s', (_name, labels, outcome, confidence) => {
    expect(outcomeOf([...labels])).toEqual({ outcome, confidence });
  });

  it('goal verdict decides session', () => {
    const turns = labelTurns([correction('t1')], IDS);
    const verdict = lab('goal_verdict', null, 'success', 0.9);
    expect(labelSession(turns, [verdict])).toEqual({ outcome: 'success', confidence: 0.9 });
  });

  it('a verdict just under 0.7 does not decide; 0.7 does', () => {
    const turns = labelTurns([approval('t1')], IDS);
    expect(labelSession(turns, [lab('goal_verdict', null, 'failure', 0.69)]).outcome).toBe(
      'success',
    );
    expect(labelSession(turns, [lab('goal_verdict', null, 'failure', 0.7)]).outcome).toBe(
      'failure',
    );
  });

  it('K3 verdict ties break on id, not input order', () => {
    const a = lab('goal_verdict', null, 'success', 0.9, { id: 'a' });
    const b = lab('goal_verdict', null, 'failure', 0.9, { id: 'b' });
    expect(labelSession([], [a, b]).outcome).toBe('failure');
    expect(labelSession([], [b, a]).outcome).toBe('failure');
  });

  it('thresholds sit where the rules say', () => {
    expect([CLEAR_OUTCOME_MIN_CONFIDENCE, CONFLICT_FLOOR]).toEqual([0.7, 0.5]);
  });
});
