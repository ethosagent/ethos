import { caseFromSessionTurn, SESSION_EXTRA_CRITERIA } from '@ethosagent/learning-inbox';
import type { Session, StoredMessage } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { labelSession, labelTurns } from '../labeller';
import { MINABLE_OUTCOMES, minedCaseTurns } from '../miner';
import { labelId } from '../store';
import type { OutcomeLabel, OutcomeSource, SessionOutcome, TurnOutcome } from '../types';

const T0 = '2026-12-01T10:00:00.000Z';

function session(key = 'cli:proj'): Session {
  return { id: 's1', key, platform: 'cli', model: 'm', provider: 'p' } as unknown as Session;
}

function msg(id: string, role: 'user' | 'assistant', content: string): StoredMessage {
  return { id, sessionId: 's1', role, content, timestamp: new Date(T0) } as StoredMessage;
}

const MESSAGES: StoredMessage[] = [
  msg('u0', 'user', 'first question'),
  msg('a0', 'assistant', 'first answer'),
  msg('u1', 'user', 'second question'),
  msg('a1', 'assistant', 'second answer'),
  msg('u2', 'user', 'third question'),
  msg('a2', 'assistant', 'third answer'),
];
const IDS = ['u0', 'u1', 'u2'];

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

function mine(
  labels: OutcomeLabel[],
  over: { shared?: boolean; key?: string; turns?: TurnOutcome[]; outcome?: SessionOutcome } = {},
) {
  const turns = over.turns ?? labelTurns(labels, IDS);
  return minedCaseTurns({
    session: session(over.key),
    messages: MESSAGES,
    turns,
    labels,
    sessionOutcome:
      over.outcome ??
      labelSession(
        turns,
        labels.filter((l) => l.messageId === null),
      ).outcome,
    shared: over.shared ?? false,
    minConfidence: 0.7,
  });
}

describe('minedCaseTurns', () => {
  it('MINABLE_OUTCOMES names success, failure and recovered only', () => {
    expect([...MINABLE_OUTCOMES]).toEqual(['success', 'failure', 'recovered']);
  });

  it('R7 shared session yields no turn', () => {
    const labels = [lab('approval', 'u0', 'success', 0.9)];
    expect(mine(labels)).toHaveLength(1);
    expect(mine(labels, { shared: true })).toEqual([]);
  });

  it('mined turns carry the shared flag, so caseFromSessionTurn refuses a shared turn', () => {
    const turn = mine([lab('approval', 'u0', 'success', 0.9)])[0]?.turn;
    expect(turn).toMatchObject({ shared: false });
    expect(turn).toBeDefined();
    if (!turn) throw new Error('no turn mined');
    expect(caseFromSessionTurn('sage', turn, 'core', T0)).not.toBeNull();
    expect(caseFromSessionTurn('sage', { ...turn, shared: true }, 'core', T0)).toBeNull();
  });

  it('excluded key (cron:, replay:) yields nothing', () => {
    const labels = [lab('approval', 'u0', 'success', 0.9)];
    expect(mine(labels, { key: 'cron:nightly' })).toEqual([]);
    expect(mine(labels, { key: 'replay:abc' })).toEqual([]);
  });

  it('only clear turns are mined', () => {
    const labels = [lab('approval', 'u0', 'success', 0.9), lab('retry', 'u1', 'failure', 0.6)];
    const out = mine(labels);
    expect(out.map((m) => m.turn.messageId)).toEqual(['u0']);
    expect(out[0]).toMatchObject({ sessionId: 's1', role: 'succeeded' });
    expect(out[0]?.turn).toMatchObject({
      sessionKey: 'cli:proj',
      prompt: 'first question',
      sourceRefPrefix: 'session-outcome',
    });
  });

  it('below-confidence turns are not mined even when the outcome is clear', () => {
    const labels = [lab('approval', 'u0', 'success', 0.9)];
    const out = minedCaseTurns({
      session: session(),
      messages: MESSAGES,
      turns: labelTurns(labels, IDS),
      labels,
      sessionOutcome: 'success',
      shared: false,
      minConfidence: 0.95,
    });
    expect(out).toEqual([]);
  });

  it('mixed turns and mixed sessions are never mined', () => {
    const mixedTurn = [
      lab('approval', 'u0', 'success', 0.9),
      lab('correction', 'u0', 'failure', 0.9),
    ];
    expect(mine(mixedTurn)).toEqual([]);
    // success then failure only: session is mixed, so even the clear turns are skipped.
    const mixedSession = [
      lab('approval', 'u0', 'success', 0.9),
      lab('correction', 'u1', 'failure', 0.9),
    ];
    expect(mine(mixedSession)).toEqual([]);
  });

  it('recovered sessions are mined', () => {
    const labels = [lab('correction', 'u0', 'failure', 0.9), lab('approval', 'u1', 'success', 0.9)];
    const out = mine(labels);
    expect(out.map((m) => [m.turn.messageId, m.role])).toEqual([
      ['u0', 'failed'],
      ['u1', 'succeeded'],
    ]);
  });

  it('failed turn carries correction criterion; reversed correction does not', () => {
    const live = [lab('correction', 'u0', 'failure', 0.9, { evidence: 'no, use pnpm not npm' })];
    const out = mine(live);
    expect(out[0]?.role).toBe('failed');
    expect(out[0]?.turn.criteria).toEqual([
      'does not repeat the corrected mistake: no, use pnpm not npm',
    ]);

    // A retry keeps the turn a clear failure after the correction is reversed.
    const reversed = [
      lab('correction', 'u0', 'failure', 0.9, { evidence: 'no, use pnpm not npm', reversed: true }),
      lab('retry', 'u0', 'failure', 0.8),
    ];
    const r = mine(reversed);
    expect(r[0]?.role).toBe('failed');
    expect(r[0]?.turn.criteria ?? []).toEqual([]);
  });

  it('reversal label with reversed:false everywhere still drops the correction criterion', () => {
    const labels = [
      lab('correction', 'u0', 'failure', 0.9, { evidence: 'use pnpm' }),
      lab('reversal', 'u1', 'success', 0.9),
      lab('retry', 'u0', 'failure', 0.8),
    ];
    expect(labels.every((l) => !l.reversed)).toBe(true);
    const out = mine(labels);
    const u0 = out.find((m) => m.turn.messageId === 'u0');
    expect(u0?.role).toBe('failed');
    expect(u0?.turn.criteria ?? []).toEqual([]);
  });

  it('criteria are capped at SESSION_EXTRA_CRITERIA and the most recent correction wins', () => {
    const labels = [
      lab('correction', 'u0', 'failure', 0.9, { evidence: 'first', id: 'c1' }),
      lab('correction', 'u0', 'failure', 0.9, {
        evidence: 'second',
        id: 'c2',
        observedAt: '2026-12-01T10:01:00.000Z',
      }),
      lab('correction', 'u0', 'failure', 0.9, {
        evidence: 'third',
        id: 'c3',
        observedAt: '2026-12-01T10:02:00.000Z',
      }),
    ];
    const criteria = mine(labels)[0]?.turn.criteria;
    expect(criteria).toHaveLength(SESSION_EXTRA_CRITERIA);
    expect(criteria?.[0]).toBe('does not repeat the corrected mistake: third');
  });

  it('end to end: the frozen case carries the most recent correction criterion', () => {
    const labels = [
      lab('correction', 'u0', 'failure', 0.9, { evidence: 'older', id: 'c1' }),
      lab('correction', 'u0', 'failure', 0.9, {
        evidence: 'newer',
        id: 'c2',
        observedAt: '2026-12-01T10:05:00.000Z',
      }),
    ];
    const turn = mine(labels)[0]?.turn;
    expect(turn).toBeDefined();
    if (!turn) return;
    const c = caseFromSessionTurn('sage', turn, 'core', T0);
    const values = c?.assertions.map((a) => a.value) ?? [];
    expect(values).toHaveLength(2 + SESSION_EXTRA_CRITERIA);
    expect(values.at(-1)).toBe('does not repeat the corrected mistake: newer');
  });

  it('a stored mixed session outcome is never mined, whatever the turns say', () => {
    const labels = [lab('approval', 'u0', 'success', 0.9)];
    expect(mine(labels, { outcome: 'mixed' })).toEqual([]);
  });

  it('context holds up to 4 preceding plain-text messages, oldest first', () => {
    const labels = [lab('approval', 'u2', 'success', 0.9)];
    const out = mine(labels);
    expect(out[0]?.turn.context).toEqual([
      'first question',
      'first answer',
      'second question',
      'second answer',
    ]);
  });
});
