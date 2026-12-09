// Task 2.6a: how a question reaches the owner channel and how the surface-facing methods behave
// while missions are off (packages/wiring/src/compose-missions-questions.ts).

import type { Mission } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import {
  createQuestionDelivery,
  type QuestionPartsDeps,
  questionMethods,
  questionText,
} from '../compose-missions-questions';

const mission = { id: 'm1', title: 'Habit Coach' } as Mission;
const question = {
  kind: 'question' as const,
  missionId: 'm1',
  title: 'Habit Coach',
  questionId: 'q1',
  text: 'May I run terminal?',
  options: [{ label: 'Allow once' }, { label: 'Do not allow' }],
  parkedItem: 'Add a streak counter',
};

function deliveryDeps(channel: string | null, over: Partial<QuestionPartsDeps> = {}) {
  return {
    ownerChannelOf: async () => channel,
    notify: () => undefined,
    sendCard: () => undefined,
    ...over,
  } as unknown as QuestionPartsDeps;
}

describe('question delivery', () => {
  it('a local owner channel sends nothing: the web page and the inbox list open questions', async () => {
    const notify = vi.fn(async () => true as const);
    const sendCard = vi.fn(async () => true as const);
    await createQuestionDelivery(
      deliveryDeps('local', { notify: () => notify, sendCard: () => sendCard }),
    )(mission, question);
    expect(notify).not.toHaveBeenCalled();
    expect(sendCard).not.toHaveBeenCalled();
  });

  it('an external chat gets the card when a sender is bound', async () => {
    const sendCard = vi.fn(async () => true as const);
    await createQuestionDelivery(deliveryDeps('slack:D1', { sendCard: () => sendCard }))(
      mission,
      question,
    );
    expect(sendCard).toHaveBeenCalledWith(
      { platform: 'slack', chatId: 'D1' },
      question,
      questionText(question, 'slack'),
    );
  });

  it('with no card sender the text goes through the report notifier', async () => {
    const notify = vi.fn(async () => true as const);
    await createQuestionDelivery(deliveryDeps('telegram:42', { notify: () => notify }))(
      mission,
      question,
    );
    expect(notify).toHaveBeenCalledWith({ platform: 'telegram', chatId: '42' }, expect.any(String));
  });

  it('the text names the parked item, the options and where to answer, with no internal words', () => {
    const text = questionText(question);
    expect(text).toContain('Add a streak counter');
    expect(text).toContain('0: Allow once / 1: Do not allow');
    expect(text).toContain('ethos missions answer m1 q1');
    expect(text).toContain('ethos missions questions m1');
    expect(text).not.toMatch(/YOLO|ledger|charter|grant/i);
  });
});

describe('markup in the text is neutralised', () => {
  const hostile = { ...question, text: 'run <@U1> & <https://evil|click> ```x``` [a](http://b)' };
  it('slack: fenced, a fence inside is defused; the adapter escapes & < > once (pinned in mission-card-platforms.test.ts)', () => {
    const text = questionText(hostile, 'slack');
    expect(text).toContain("run <@U1> & <https://evil|click> '''x'''");
    expect(text.split('```')).toHaveLength(3);
  });
  it('telegram: fenced so no link or spoiler renders', () => {
    const text = questionText(hostile, 'telegram');
    expect(text.startsWith('```\n')).toBe(true);
    expect(text.split('```')).toHaveLength(3);
  });
  it('an approval too long for a card names the web and offers no allow option', () => {
    const text = questionText({ ...question, hideOptions: [0] }, 'slack');
    expect(text).toContain('1: Do not allow');
    expect(text).not.toContain('0: Allow once');
    expect(text).toContain('approve on the web page');
  });
});

describe('question methods', () => {
  const refusals = {
    disabled: { code: 'missions_disabled', message: 'off' },
    disposed: { code: 'missions_disposed', message: 'gone' },
  };
  const methods = (inert: boolean, disposed = false) =>
    questionMethods({
      guarded: (fn) => fn(),
      disposed: () => disposed,
      inert: async () => inert,
      locked: async (fn) => ({ held: true, value: await fn() }),
      build: () => {
        throw new Error('must not open a ledger');
      },
      refusals,
    });

  it('while missions are off and no ledger exists nothing opens', async () => {
    const m = methods(true);
    expect(await m.openQuestions('m1')).toEqual([]);
    await expect(m.answerQuestion({ questionId: 'q', option: 0, actor: 'cli' })).rejects.toThrow(
      /missions_disabled/,
    );
    await expect(m.undoAction('a', 'cli')).rejects.toThrow(/missions_disabled/);
    await expect(
      m.recordRefusedTap({ questionId: 'q', platform: 'slack', userId: 'U' }),
    ).resolves.toBe(undefined);
  });

  it('the owner\'s "Land" on land_yolo_accepted lands now; another answer or question does not', async () => {
    const payloads: Record<string, string> = {
      qland: JSON.stringify({ key: 'land_yolo_accepted:g1:2', text: 'Land?' }),
      qother: JSON.stringify({ key: 'diagnose:p1:g1', text: 'Retry?' }),
    };
    const landNow = vi.fn(async () => undefined);
    const m = questionMethods({
      guarded: (fn) => fn(),
      disposed: () => false,
      inert: async () => false,
      locked: async (fn) => ({ held: true, value: await fn() }),
      build: () =>
        ({
          questions: { decide: async () => ({ ok: true, kind: 'answered' }) },
          view: {
            getEvent: (id: string) =>
              payloads[id] === undefined
                ? null
                : { id, missionId: 'm1', kind: 'question', payloadJson: payloads[id] },
          },
        }) as never,
      refusals,
      landNow,
    });
    await m.answerQuestion({ questionId: 'qland', option: 1, actor: 'cli' });
    await m.answerQuestion({ questionId: 'qother', option: 0, actor: 'cli' });
    expect(landNow).not.toHaveBeenCalled();
    await m.answerQuestion({ questionId: 'qland', option: 0, actor: 'cli' });
    expect(landNow).toHaveBeenCalledWith('m1');
  });

  it('a disposed runtime refuses writes', async () => {
    await expect(
      methods(false, true).answerQuestion({ questionId: 'q', option: 0, actor: 'cli' }),
    ).rejects.toThrow(/missions_disposed/);
  });
});
