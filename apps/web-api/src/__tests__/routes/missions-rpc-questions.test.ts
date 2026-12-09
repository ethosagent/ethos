// `missions/questions` and `missions/answerQuestion` (plan missions Task 2.6a, UI parity): the web
// answers the same open questions a card does, as `web:admin`, never as an actor the body names.
// The harness is missions-rpc-fixtures.ts.

import {
  MissionsAnswerQuestionOutputSchema,
  MissionsQuestionsOutputSchema,
} from '@ethosagent/web-contracts';
import type { MissionsRuntime } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { SAME, useMissionsRpc } from './missions-rpc-fixtures';

const QUESTION = {
  id: 'q1',
  missionId: 'm1',
  text: 'May I run terminal?',
  options: [{ label: 'Allow once' }, { label: 'Do not allow' }],
  recommended: 0,
  parkedItem: 'Add a streak counter',
  webOnly: true,
  argsSha: 'abcdef012345',
  at: '2026-12-07T00:00:00.000Z',
};
const FYI = {
  id: 'f1',
  text: 'Start v1?',
  decided: 'Start it',
  options: ['Start it', 'Not yet'],
  decidedIndex: 0,
  overridden: false,
  at: '2026-12-07T00:00:00.000Z',
};

describe('missions RPC questions', () => {
  const h = useMissionsRpc();
  const { boot, call, as, bodyAs, errorOf } = h;

  const runtimeWith = (
    answer: (...a: unknown[]) => Promise<unknown>,
    seen: string[] = [],
  ): MissionsRuntime =>
    ({
      open: async () => ({
        view: { getMission: (id: string) => (id === 'm1' ? { id } : null) },
      }),
      openQuestions: async (id: string) => {
        seen.push(id);
        return id === 'm1' ? [QUESTION] : [];
      },
      recentFyis: async () => [FYI],
      recentWakes: async () => [
        {
          wakeupId: 'w1',
          state: 'fired',
          source: 'event',
          reason: 'git ci_failed abc',
          eventRef: 'git:ci_failed:abc',
          at: '2026-12-07T00:00:00.000Z',
        },
      ],
      answerQuestion: answer,
    }) as never;

  it('lists the open questions of a mission without internal fields', async () => {
    const seen: string[] = [];
    await boot({ missions: runtimeWith(async () => null, seen) });
    const res = await call('missions/questions', { id: 'm1' }, as());
    expect(res.status).toBe(200);
    const out = await bodyAs(res, MissionsQuestionsOutputSchema);
    expect(out.questions).toEqual([
      {
        id: 'q1',
        text: 'May I run terminal?',
        options: ['Allow once', 'Do not allow'],
        recommended: 0,
        parkedItem: 'Add a streak counter',
        webOnly: true,
        argsSha: 'abcdef012345',
        at: QUESTION.at,
      },
    ]);
    expect(out.fyis).toEqual([FYI]);
    expect(out.wakes).toEqual([
      {
        id: 'w1',
        state: 'fired',
        source: 'event',
        reason: 'git ci_failed abc',
        eventRef: 'git:ci_failed:abc',
        at: '2026-12-07T00:00:00.000Z',
      },
    ]);
    expect(seen).toEqual(['m1']);
    expect((await call('missions/questions', { id: 'ghost' }, as())).status).toBe(404);
  });

  it('an answer is recorded as web:admin with the option index', async () => {
    const calls: unknown[] = [];
    await boot({
      missions: runtimeWith(async (input) => {
        calls.push(input);
        return { ok: true, kind: 'answered', label: 'Allow once' };
      }),
    });
    const res = await call('missions/answerQuestion', { questionId: 'q1', option: 0 }, as());
    expect(res.status).toBe(200);
    expect(await bodyAs(res, MissionsAnswerQuestionOutputSchema)).toEqual({
      kind: 'answered',
      label: 'Allow once',
    });
    expect(calls).toEqual([{ questionId: 'q1', option: 0, actor: 'web:admin' }]);
  });

  it('a bearer key answers as web:admin and the runtime is told which key', async () => {
    const calls: unknown[] = [];
    await boot({
      missions: runtimeWith(async (input) => {
        calls.push(input);
        return { ok: true, kind: 'answered', label: 'Allow once' };
      }),
    });
    const { secret, record } = await h.apiKeys.create({
      name: 'phone',
      scopes: ['missions:write'],
    });
    const res = await call(
      'missions/answerQuestion',
      { questionId: 'q1', option: 0 },
      { authorization: `Bearer ${secret}`, ...SAME },
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      { questionId: 'q1', option: 0, actor: 'web:admin', via: { keyId: record.id } },
    ]);
  });

  it('skip is an answer of "skip"', async () => {
    const calls: unknown[] = [];
    await boot({
      missions: runtimeWith(async (input) => {
        calls.push(input);
        return { ok: true, kind: 'skipped' };
      }),
    });
    const res = await call('missions/answerQuestion', { questionId: 'q1', option: 'skip' }, as());
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ questionId: 'q1', option: 'skip', actor: 'web:admin' }]);
  });

  it('a body actor is refused (400) and nothing is answered', async () => {
    const calls: unknown[] = [];
    await boot({
      missions: runtimeWith(async (input) => {
        calls.push(input);
        return { ok: true, kind: 'answered' };
      }),
    });
    const res = await call(
      'missions/answerQuestion',
      { questionId: 'q1', option: 0, actor: 'owner:slack:U1' },
      as(),
    );
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('409 when already answered, 422 for a bad option, a 5xx when the lock is busy', async () => {
    await boot({ missions: runtimeWith(async () => ({ ok: false, code: 'already_answered' })) });
    const answered = await call('missions/answerQuestion', { questionId: 'q1', option: 0 }, as());
    expect(answered.status).toBe(409);
    expect((await errorOf(answered)).data?.reason).toBe('already_answered');

    await boot({ missions: runtimeWith(async () => ({ ok: false, code: 'bad_option' })) });
    expect(
      (await call('missions/answerQuestion', { questionId: 'q1', option: 9 }, as())).status,
    ).toBe(422);

    await boot({ missions: runtimeWith(async () => null) });
    expect(
      (await call('missions/answerQuestion', { questionId: 'q1', option: 0 }, as())).status,
    ).toBeGreaterThanOrEqual(500);
  });

  it('a bearer key is refused on both procedures', async () => {
    await boot({ missions: runtimeWith(async () => null) });
    const { secret } = await h.apiKeys.create({ name: 'k', scopes: ['sessions:read'] });
    const headers = { authorization: `Bearer ${secret}`, ...SAME };
    for (const [path, input] of [
      ['missions/questions', { id: 'm1' }],
      ['missions/answerQuestion', { questionId: 'q1', option: 0 }],
    ] as const) {
      expect((await call(path, input, headers)).status).toBe(403);
    }
  });
});
