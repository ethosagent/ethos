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
let seq = 0;

function lab(
  source: OutcomeSource,
  messageId: string | null,
  polarity: 'success' | 'failure',
  confidence: number,
  over: Partial<OutcomeLabel> = {},
): OutcomeLabel {
  seq += 1;
  const base = {
    source,
    sessionId: 's1',
    messageId,
    polarity,
    confidence,
    evidence: 'x',
    observedAt: `2026-12-01T10:00:${String(seq % 60).padStart(2, '0')}.000Z`,
    ...over,
  };
  return {
    sessionKey: 'cli:proj',
    personalityId: 'sage',
    labelledAt: '2026-12-02T03:00:00.000Z',
    reversed: false,
    ...base,
    id: labelId(base),
  };
}
const correction = (m: string) => lab('correction', m, 'failure', 0.7, { correctionKey: 'k1' });
const approval = (m: string) => lab('approval', m, 'success', 0.7);
const reversal = (m: string) => lab('reversal', m, 'success', 0.8);

describe('labelTurns', () => {
  it('R1 reversal neutralises the prior correction', () => {
    const c = correction('t1');
    const labels = [c, reversal('t2')];
    const reversed = applyReversals(labels, IDS);
    expect(reversed.find((l) => l.id === c.id)?.reversed).toBe(true);
    expect(labels[0]?.reversed).toBe(false); // input not mutated
    const turns = labelTurns(labels, IDS);
    expect(turns.find((t) => t.messageId === 't1')?.outcome).toBe('unclear');
    expect(turns.find((t) => t.messageId === 't2')?.outcome).toBe('unclear');
    expect(labelTurns(reversed, IDS)).toEqual(turns);
  });

  it('R1 thumbs-up after correction wins', () => {
    const labels = [correction('t1'), lab('user_feedback', 't1', 'success', 1)];
    const t1 = labelTurns(labels, IDS).find((t) => t.messageId === 't1');
    expect(t1?.outcome).toBe('success');
    expect(t1?.confidence).toBe(0.95);
  });

  it('latest feedback decides', () => {
    const labels = [
      lab('user_feedback', 't1', 'success', 1, { observedAt: '2026-12-01T10:00:00.000Z' }),
      lab('user_feedback', 't1', 'failure', 1, { observedAt: '2026-12-01T10:05:00.000Z' }),
    ];
    expect(labelTurns(labels, IDS)[1]).toMatchObject({ outcome: 'failure', confidence: 0.95 });
  });

  it('R2 conflicting turn is mixed', () => {
    const labels = [lab('tool_error', 't1', 'failure', 0.5), approval('t1')];
    const turns = labelTurns(labels, IDS);
    expect(turns[1]?.outcome).toBe('mixed');
    expect(labelSession(turns, []).outcome).toBe('mixed');
  });

  it('weak signals alone are unclear', () => {
    const turns = labelTurns([lab('tool_error', 't1', 'failure', 0.5)], IDS);
    expect(turns[1]).toMatchObject({ outcome: 'unclear' });
  });

  it('a clear polarity wins at its max confidence', () => {
    const turns = labelTurns([lab('tool_error', 't1', 'failure', 0.4), correction('t1')], IDS);
    expect(turns[1]).toMatchObject({ outcome: 'failure', confidence: 0.7 });
  });

  it('ignores a correction on the first user message (no assistant reply yet)', () => {
    expect(labelTurns([correction('t0')], IDS)[0]?.outcome).toBe('unclear');
  });

  it('returns one outcome per user message in order, ignoring unknown ids', () => {
    const turns = labelTurns([approval('zz'), lab('goal_verdict', null, 'success', 0.9)], IDS);
    expect(turns.map((t) => t.messageId)).toEqual(IDS);
    expect(turns.every((t) => t.outcome === 'unclear')).toBe(true);
  });

  it('absorbs "No, thanks" style text false positives as mixed', () => {
    const turns = labelTurns([correction('t1'), approval('t1')], IDS);
    expect(turns[1]?.outcome).toBe('mixed');
  });
});

describe('applyReversals', () => {
  it('targets only the nearest preceding turn with a correction', () => {
    const c1 = correction('t1');
    const c2 = correction('t2');
    const out = applyReversals([c1, c2, reversal('t3')], IDS);
    expect(out.find((l) => l.id === c1.id)?.reversed).toBe(false);
    expect(out.find((l) => l.id === c2.id)?.reversed).toBe(true);
  });

  it('does nothing when no earlier correction exists', () => {
    const out = applyReversals([reversal('t1')], IDS);
    expect(out.every((l) => !l.reversed)).toBe(true);
  });
});

describe('labelSession', () => {
  it('R2 recovered session', () => {
    const turns = labelTurns([correction('t1'), approval('t2')], IDS);
    expect(labelSession(turns, [])).toEqual({ outcome: 'recovered', confidence: 0.7 });
  });

  it('goal verdict decides session', () => {
    const turns = labelTurns([correction('t1')], IDS);
    const verdict = lab('goal_verdict', null, 'success', 0.9);
    expect(labelSession(turns, [verdict])).toEqual({ outcome: 'success', confidence: 0.9 });
  });

  it('a weak goal verdict does not decide', () => {
    const turns = labelTurns([approval('t1')], IDS);
    const verdict = lab('goal_verdict', null, 'failure', 0.6);
    expect(labelSession(turns, [verdict]).outcome).toBe('success');
  });

  it('all clear turns agreeing give that polarity at the max confidence', () => {
    const turns = labelTurns([correction('t1'), correction('t2')], IDS);
    expect(labelSession(turns, [])).toEqual({ outcome: 'failure', confidence: 0.7 });
  });

  it('success followed by failure is mixed, never mined', () => {
    const turns = labelTurns([approval('t1'), correction('t2')], IDS);
    expect(labelSession(turns, []).outcome).toBe('mixed');
  });

  it('no clear turn is unclear', () => {
    expect(labelSession(labelTurns([], IDS), [])).toEqual({ outcome: 'unclear', confidence: 0 });
  });

  it('exports the thresholds', () => {
    expect(CLEAR_OUTCOME_MIN_CONFIDENCE).toBe(0.7);
    expect(CONFLICT_FLOOR).toBe(0.5);
  });
});
