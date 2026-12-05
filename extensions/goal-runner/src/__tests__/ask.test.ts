import type { GoalEvent, GoalEventType } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  askGoal,
  askState,
  findAnswer,
  formatQuestion,
  pendingQuestion,
  questionExpired,
} from '../ask';

let seq = 0;
function ev(eventType: GoalEventType, payload: Record<string, unknown>): GoalEvent {
  seq++;
  return { id: seq, goalId: 'g1', seq, eventType, payload, createdAt: seq };
}
const question = (qid: string, text = 'where is the file?') =>
  ev('steer', { message: formatQuestion(qid, text) });
const say = (text: string) => ev('turn_text', { text });

describe('formatQuestion', () => {
  it('is deterministic for a given qid and names the answer marker', () => {
    expect(formatQuestion('q_1', 'what now?')).toBe(
      `[QUESTION q_1] what now? Answer from this goal's own workspace in your next reply, starting the answer with "ANSWER q_1:", then continue the goal.`,
    );
    expect(formatQuestion('q_1', 'what now?')).toBe(formatQuestion('q_1', 'what now?'));
  });
});

describe('findAnswer', () => {
  it('returns the text after the marker in the first later turn_text', () => {
    const events = [question('q_1'), say('working'), say('ANSWER q_1: /tmp/out.txt\nmore')];
    expect(findAnswer(events, 'q_1')).toBe('/tmp/out.txt\nmore');
  });

  it('ignores a marker that appears before the question steer event', () => {
    const events = [say('ANSWER q_1: stale'), question('q_1')];
    expect(findAnswer(events, 'q_1')).toBeNull();
  });

  it('ignores another qid, including a qid that is a prefix of this one', () => {
    const events = [question('q_1'), question('q_10'), say('ANSWER q_10: ten')];
    expect(findAnswer(events, 'q_1')).toBeNull();
    expect(findAnswer(events, 'q_10')).toBe('ten');
  });

  it('returns null with no marker, or when the question was never asked', () => {
    expect(findAnswer([question('q_1'), say('nothing')], 'q_1')).toBeNull();
    expect(findAnswer([say('ANSWER q_9: x')], 'q_9')).toBeNull();
  });
});

describe('pendingQuestion', () => {
  it('is the qid of a question with no answer, null once answered or when none asked', () => {
    expect(pendingQuestion([])).toBeNull();
    expect(pendingQuestion([ev('steer', { message: 'plain steer' })])).toBeNull();
    expect(pendingQuestion([question('q_2')])).toBe('q_2');
    expect(pendingQuestion([question('q_2'), say('ANSWER q_2: ok')])).toBeNull();
  });
});

describe('pendingQuestion expires at attempt end', () => {
  it('a question asked during an attempt expires at the next attempt boundary', () => {
    const q = question('q_5');
    expect(pendingQuestion([ev('run_start', {}), q, say('working')])).toBe('q_5');
    for (const boundary of ['attempt_start', 'complete_rejected', 'done'] as const) {
      const events = [ev('run_start', {}), q, ev(boundary, {})];
      expect(questionExpired(events, 1)).toBe(true);
      expect(pendingQuestion(events)).toBeNull();
    }
  });

  it('a question queued between attempts is delivered by the next attempt_start, then expires', () => {
    const q = question('q_6');
    const queued = [ev('complete_rejected', {}), q, ev('attempt_start', { attemptN: 2 })];
    expect(pendingQuestion(queued)).toBe('q_6');
    expect(pendingQuestion([...queued, ev('complete_rejected', {})])).toBeNull();
  });

  it('a resume records no boundary: a question asked before the crash stays pending until the attempt ends', () => {
    // GoalRunner.resume re-enters the same attempt and appends no second attempt_start (resume-attempt-start.test.ts);
    // the resumed session still has the question in its history, so it is not expired by the resume.
    const events = [ev('run_start', {}), ev('attempt_start', { attemptN: 1 }), question('q_9')];
    expect(pendingQuestion(events)).toBe('q_9');
    expect(pendingQuestion([...events, ev('complete_rejected', {})])).toBeNull();
  });

  it('an expired question no longer blocks askGoal', () => {
    const events = [ev('run_start', {}), question('q_7'), ev('attempt_start', { attemptN: 2 })];
    const r = askGoal(
      () => true,
      { get: () => ({ status: 'running' }) as never, getEvents: () => events },
      'g1',
      'again?',
      {
        newQid: () => 'q_8',
      },
    );
    expect(r).toEqual({ ok: true, qid: 'q_8' });
  });
});

describe('askGoal', () => {
  function fakeStore(status: string | undefined, events: GoalEvent[] = []) {
    return {
      get: () => (status ? ({ status } as never) : null),
      getEvents: () => events,
    };
  }

  it('steers once with the formatted question and returns the injected qid', () => {
    const sent: string[] = [];
    const r = askGoal(
      (_id, m) => {
        sent.push(m);
        return true;
      },
      fakeStore('running'),
      'g1',
      'hello?',
      { newQid: () => 'q_1' },
    );
    expect(r).toEqual({ ok: true, qid: 'q_1' });
    expect(sent).toEqual([formatQuestion('q_1', 'hello?')]);
  });

  it('refuses a second question while one is unanswered, without steering', () => {
    let steered = 0;
    const r = askGoal(
      () => {
        steered++;
        return true;
      },
      fakeStore('running', [question('q_1')]),
      'g1',
      'again?',
    );
    expect(r).toEqual({ ok: false, reason: 'question-pending', qid: 'q_1' });
    expect(steered).toBe(0);
  });

  it('accepts a new question once the earlier one is answered', () => {
    const r = askGoal(
      () => true,
      fakeStore('running', [question('q_1'), say('ANSWER q_1: done')]),
      'g1',
      'next?',
      { newQid: () => 'q_2' },
    );
    expect(r).toEqual({ ok: true, qid: 'q_2' });
  });

  it('reports goal-not-running for an unknown goal or a status steer refuses', () => {
    let steered = 0;
    const steer = () => {
      steered++;
      return true;
    };
    expect(askGoal(steer, fakeStore(undefined), 'g1', 'q')).toEqual({
      ok: false,
      reason: 'goal-not-running',
    });
    expect(askGoal(steer, fakeStore('completed', [question('q_1')]), 'g1', 'q')).toEqual({
      ok: false,
      reason: 'goal-not-running',
    });
    expect(steered).toBe(0);
  });

  it('reports goal-not-running when steer itself refuses', () => {
    expect(askGoal(() => false, fakeStore('running'), 'g1', 'q')).toEqual({
      ok: false,
      reason: 'goal-not-running',
    });
  });

  it('generates a q_-prefixed id by default', () => {
    const r = askGoal(() => true, fakeStore('running'), 'g1', 'q');
    expect(r.ok && r.qid).toMatch(/^q_[0-9a-f]{6}$/);
  });
});

describe('askState (what goals.get reports)', () => {
  it('is null before any question', () => {
    expect(askState('running', [say('hello')])).toBeNull();
  });

  it('a pending question blocks a new one; its text comes back without the instructions', () => {
    const state = askState('running', [question('q_1', 'where is it?')]);
    expect(state).toEqual({
      qid: 'q_1',
      question: 'where is it?',
      answer: null,
      pending: true,
      canAsk: false,
    });
  });

  it('an answered question shows its answer and frees the next ask on a live goal only', () => {
    const events = [question('q_1'), say('ANSWER q_1: /tmp/x')];
    expect(askState('judging', events)).toMatchObject({
      answer: '/tmp/x',
      pending: false,
      canAsk: true,
    });
    expect(askState('completed', events)).toMatchObject({ pending: false, canAsk: false });
  });
});
