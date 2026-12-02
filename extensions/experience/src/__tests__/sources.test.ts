import type { GoalAttempt, GoalStatus, Session, StoredMessage } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { applyReversals, labelTurns } from '../labeller';
import {
  feedbackSource,
  type GoalVerdictRead,
  goalVerdictSource,
  transcriptSource,
  undoSource,
} from '../sources';
import { labelId } from '../store';
import type { SignalWindow } from '../types';

const T = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();

function msg(
  id: string,
  role: StoredMessage['role'],
  content: string,
  min: number,
  over: Partial<StoredMessage> = {},
): StoredMessage {
  return { id, sessionId: 's1', role, content, timestamp: new Date(T(min)), ...over };
}

const session = { id: 's1', key: 'cli:p', personalityId: 'sage' } as unknown as Session;

function win(messages: StoredMessage[]): SignalWindow {
  return {
    personalityId: 'sage',
    session,
    messages,
    windowStart: T(0),
    windowEnd: T(59),
  };
}

describe('transcriptSource', () => {
  it('transcript: correction labels the previous turn', async () => {
    const out = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'use pnpm', 0),
        msg('a1', 'assistant', 'ok npm', 1),
        msg('u2', 'user', 'no, use pnpm instead', 2),
        msg('a2', 'assistant', 'fixed', 3),
        msg('u3', 'user', 'thanks', 4),
      ]),
    );
    const c = out.find((s) => s.source === 'correction');
    expect(c).toMatchObject({ messageId: 'u1', polarity: 'failure', confidence: 0.7 });
    expect(c?.correctionKey).toBeTruthy();
    const a = out.find((s) => s.source === 'approval');
    expect(a).toMatchObject({ messageId: 'u2', polarity: 'success', confidence: 0.7 });
  });

  it('a correction in the first user message has no prior turn and yields no signal', async () => {
    const out = await transcriptSource().collect(
      win([msg('u1', 'user', 'no, use pnpm', 0), msg('a1', 'assistant', 'ok', 1)]),
    );
    expect(out.filter((s) => s.source === 'correction')).toEqual([]);
  });

  it('reversal is emitted on the previous turn like every follow-up signal', async () => {
    const out = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'use pnpm', 0),
        msg('a1', 'assistant', 'npm', 1),
        msg('u2', 'user', 'no, use pnpm instead', 2),
        msg('a2', 'assistant', 'pnpm', 3),
        msg('u3', 'user', 'actually you were right', 4),
      ]),
    );
    expect(out.find((s) => s.source === 'reversal')).toMatchObject({
      messageId: 'u2',
      polarity: 'success',
      confidence: 0.8,
    });
  });

  it('transcript: absent isError is not success', async () => {
    const mk = (id: string, isError: boolean | undefined) =>
      msg(id, 'tool_result', 'x', 1, {
        toolName: 'bash',
        ...(isError === undefined ? {} : { isError }),
      });
    const failing = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'run it', 0),
        mk('t1', true),
        mk('t2', true),
        mk('t3', undefined),
        msg('a1', 'assistant', 'done', 2),
      ]),
    );
    expect(failing.find((s) => s.source === 'tool_error')).toMatchObject({
      messageId: 'u1',
      polarity: 'failure',
      confidence: 0.5,
    });
    const recovered = await transcriptSource().collect(
      win([msg('u1', 'user', 'run it', 0), mk('t1', true), mk('t2', true), mk('t3', false)]),
    );
    expect(recovered.filter((s) => s.source === 'tool_error')).toEqual([]);
    const single = await transcriptSource().collect(
      win([msg('u1', 'user', 'run it', 0), mk('t1', true)]),
    );
    expect(single.filter((s) => s.source === 'tool_error')).toEqual([]);
  });

  it('R1 transcript reversal neutralises the correction end to end', async () => {
    const signals = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'use pnpm', 0),
        msg('a1', 'assistant', 'npm', 1),
        msg('u2', 'user', 'no, use pnpm instead', 2),
        msg('a2', 'assistant', 'pnpm', 3),
        msg('u3', 'user', 'actually you were right', 4),
        msg('a3', 'assistant', 'ok', 5),
      ]),
    );
    const labels = signals.map((sig) => ({
      ...sig,
      id: labelId(sig),
      sessionKey: 'cli:p',
      personalityId: 'sage',
      labelledAt: T(59),
      reversed: false,
    }));
    const ids = ['u1', 'u2', 'u3'];
    expect(applyReversals(labels, ids).find((l) => l.source === 'correction')?.reversed).toBe(true);
    expect(labelTurns(labels, ids)[0]?.outcome).toBe('unclear');
  });

  it('reversal with no earlier correction is a labeller no-op', async () => {
    const signals = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'use pnpm', 0),
        msg('a1', 'assistant', 'ok', 1),
        msg('u2', 'user', 'actually you were right', 2),
      ]),
    );
    expect(signals.find((s) => s.source === 'reversal')).toMatchObject({ messageId: 'u1' });
    const labels = signals.map((sig) => ({
      ...sig,
      id: labelId(sig),
      sessionKey: 'cli:p',
      personalityId: 'sage',
      labelledAt: T(59),
      reversed: false,
    }));
    expect(labelTurns(labels, ['u1', 'u2'])[0]?.outcome).not.toBe('failure');
  });

  it('an approval in the first user message has no previous turn', async () => {
    const out = await transcriptSource().collect(
      win([msg('u1', 'user', 'thanks', 0), msg('a1', 'assistant', 'hi', 1)]),
    );
    expect(out.filter((s) => s.source === 'approval')).toEqual([]);
  });

  it('one errored and one unrecorded tool result does not fire tool_error', async () => {
    const out = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'go', 0),
        msg('t1', 'tool_result', 'x', 1, { toolName: 'bash', isError: true }),
        msg('t2', 'tool_result', 'x', 1, { toolName: 'bash' }),
      ]),
    );
    expect(out.filter((s) => s.source === 'tool_error')).toEqual([]);
  });

  it('retry fires at exactly 10 minutes and not at 10 minutes 1 second', async () => {
    const at = (secs: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, secs));
    const run = (gap: number) =>
      transcriptSource().collect(
        win([
          { ...msg('u1', 'user', 'deploy it', 0), timestamp: at(0) },
          { ...msg('u2', 'user', 'deploy it', 0), timestamp: at(gap) },
        ]),
      );
    expect((await run(600)).filter((s) => s.source === 'retry')).toHaveLength(1);
    expect((await run(601)).filter((s) => s.source === 'retry')).toEqual([]);
  });

  it('retry ignores empty messages and repeated approvals', async () => {
    const empty = await transcriptSource().collect(
      win([msg('u1', 'user', '  ', 0), msg('u2', 'user', ' ', 1)]),
    );
    expect(empty.filter((s) => s.source === 'retry')).toEqual([]);
    const thanks = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'Thanks', 0),
        msg('a1', 'assistant', 'hi', 1),
        msg('u2', 'user', 'thanks', 2),
      ]),
    );
    expect(thanks.filter((s) => s.source === 'retry')).toEqual([]);
  });

  it('retry detection', async () => {
    const out = await transcriptSource().collect(
      win([
        msg('u1', 'user', 'Deploy it', 0),
        msg('a1', 'assistant', 'err', 1),
        msg('u2', 'user', '  deploy IT ', 5),
        msg('a2', 'assistant', 'err', 6),
        msg('u3', 'user', 'deploy it', 30),
      ]),
    );
    const retries = out.filter((s) => s.source === 'retry');
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ messageId: 'u1', polarity: 'failure', confidence: 0.6 });
  });
});

describe('undoSource', () => {
  it('undo source turns each soft-deleted user row into a failure', async () => {
    const undone = [msg('u9', 'user', 'wipe it', 7)];
    const out = await undoSource(async (id) => (id === 's1' ? undone : [])).collect(win([]));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      source: 'undo',
      polarity: 'failure',
      confidence: 0.8,
      sessionId: 's1',
      messageId: 'u9',
      observedAt: T(7),
    });
  });
});

function attempt(methods: Array<'command' | 'llm' | 'substring' | undefined>): GoalAttempt {
  return {
    id: 'at1',
    goalId: 'g1',
    n: 1,
    sessionKey: 'goal:g1',
    outputMd: null,
    artifacts: null,
    verdict: {
      score: 0.9,
      perCriterion: methods.map((method, i) => ({
        id: `c${i}`,
        pass: true,
        evidence: 'e',
        ...(method ? { method } : {}),
      })),
    },
    strategyUsed: 'first',
    costUsd: null,
    traceId: null,
    startedAt: 1,
    completedAt: 2,
  };
}

describe('goalVerdictSource', () => {
  const run = (read: GoalVerdictRead) => goalVerdictSource(read).collect(win([]));
  const cases: Array<[string, GoalAttempt, GoalStatus, object | null]> = [
    [
      'goal: command-checked convergence is 0.9',
      attempt(['command', 'llm']),
      'completed',
      { polarity: 'success', confidence: 0.9 },
    ],
    [
      'goal: llm-only convergence is 0.75',
      attempt(['llm']),
      'completed',
      { polarity: 'success', confidence: 0.75 },
    ],
    [
      'goal: exhausted is failure 0.8',
      attempt(['llm']),
      'exhausted',
      { polarity: 'failure', confidence: 0.8 },
    ],
    [
      'goal: substring verdict yields no signal',
      attempt(['command', 'substring']),
      'completed',
      null,
    ],
    [
      'goal: exhausted substring verdict yields no signal',
      attempt(['substring']),
      'exhausted',
      null,
    ],
    ['goal: running status yields no signal', attempt(['llm']), 'running', null],
    [
      'goal: missing verdict yields no signal',
      { ...attempt(['llm']), verdict: null },
      'completed',
      null,
    ],
  ];
  it.each(cases)('%s', async (_n, a, goalStatus, expected) => {
    const out = await run(async () => ({ attempt: a, goalStatus }));
    if (expected === null) expect(out).toEqual([]);
    else
      expect(out).toEqual([
        expect.objectContaining({ source: 'goal_verdict', messageId: null, ...expected }),
      ]);
  });

  it('goal: no attempt yields no signal', async () => {
    expect(await run(async () => null)).toEqual([]);
  });
});

describe('feedbackSource', () => {
  const row = (rating: 'up' | 'down' | 'cleared', messageId: string, createdAt = T(10)) => ({
    sessionId: 's1',
    messageId,
    personalityId: 'sage',
    rating,
    surface: 'web' as const,
    createdAt,
  });
  const messages = [
    msg('u1', 'user', 'q1', 0),
    msg('a1', 'assistant', 'r1', 1),
    msg('u2', 'user', 'q2', 2),
    msg('a2', 'assistant', 'r2', 3),
  ];

  it('feedback up/down attaches to the turn containing messageId', async () => {
    const out = await feedbackSource(() => [row('up', 'a1'), row('down', 'a2')]).collect(
      win(messages),
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      source: 'user_feedback',
      messageId: 'u1',
      polarity: 'success',
      confidence: 0.95,
    });
    expect(out[1]).toMatchObject({ messageId: 'u2', polarity: 'failure', confidence: 0.95 });
  });

  it('feedback: cleared yields no signal', async () => {
    const out = await feedbackSource(() => [row('cleared', 'a1')]).collect(win(messages));
    expect(out).toEqual([]);
  });

  it('feedback on an unknown message yields no signal', async () => {
    const out = await feedbackSource(() => [row('up', 'zzz')]).collect(win(messages));
    expect(out).toEqual([]);
  });
});
