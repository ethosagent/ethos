import type { GoalAttempt, Session, StoredMessage } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { SQLiteSessionStore } from '../../../session-sqlite/src/index';
import {
  feedbackSource,
  type GoalVerdictRead,
  goalVerdictSource,
  transcriptSource,
  undoSource,
} from '../sources';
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

  it('reversal targets the latest earlier corrected turn', async () => {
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
      messageId: 'u1',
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
  it('undo source reads soft-deleted user rows', async () => {
    const store = new SQLiteSessionStore(':memory:');
    const s = await store.createSession({
      key: 'cli:undo',
      platform: 'cli',
      provider: 'p',
      model: 'm',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        estimatedCostUsd: 0,
        apiCallCount: 0,
        compactionCount: 0,
      },
    });
    await store.appendMessage({ sessionId: s.id, role: 'user', content: 'q1' });
    await store.appendMessage({ sessionId: s.id, role: 'assistant', content: 'a1' });
    await store.undoTurns(s.id, 1);
    const out = await undoSource((id) => store.listUndoneUserMessages(id)).collect({
      ...win([]),
      session: { ...session, id: s.id },
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      source: 'undo',
      polarity: 'failure',
      confidence: 0.8,
      sessionId: s.id,
    });
    expect(out[0]?.messageId).toBeTruthy();
    store.close();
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

  it('goal: command-checked convergence is 0.9', async () => {
    const out = await run(async () => ({
      attempt: attempt(['command', 'llm']),
      goalStatus: 'completed',
    }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      source: 'goal_verdict',
      messageId: null,
      polarity: 'success',
      confidence: 0.9,
    });
  });

  it('goal: llm-only convergence is 0.75', async () => {
    const out = await run(async () => ({ attempt: attempt(['llm']), goalStatus: 'completed' }));
    expect(out[0]).toMatchObject({ polarity: 'success', confidence: 0.75 });
  });

  it('goal: exhausted is failure 0.8', async () => {
    const out = await run(async () => ({ attempt: attempt(['llm']), goalStatus: 'exhausted' }));
    expect(out[0]).toMatchObject({ polarity: 'failure', confidence: 0.8 });
  });

  it('goal: substring verdict yields no signal', async () => {
    const out = await run(async () => ({
      attempt: attempt(['command', 'substring']),
      goalStatus: 'completed',
    }));
    expect(out).toEqual([]);
  });

  it('goal: no attempt, no verdict or other status yields no signal', async () => {
    expect(await run(async () => null)).toEqual([]);
    expect(await run(async () => ({ attempt: attempt(['llm']), goalStatus: 'running' }))).toEqual(
      [],
    );
    expect(
      await run(async () => ({
        attempt: { ...attempt(['llm']), verdict: null },
        goalStatus: 'completed',
      })),
    ).toEqual([]);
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
    const out = await feedbackSource({
      latestFeedback: () => [row('up', 'a1'), row('down', 'a2')],
    }).collect(win(messages));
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
    const out = await feedbackSource({
      latestFeedback: () => [row('cleared', 'a1')],
    }).collect(win(messages));
    expect(out).toEqual([]);
  });

  it('feedback on an unknown message yields no signal', async () => {
    const out = await feedbackSource({
      latestFeedback: () => [row('up', 'zzz')],
    }).collect(win(messages));
    expect(out).toEqual([]);
  });
});
