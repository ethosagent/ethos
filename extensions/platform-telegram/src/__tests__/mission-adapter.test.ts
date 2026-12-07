import { InMemoryAttachmentCache } from '@ethosagent/storage-fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Task 2.6b: Telegram's half of the mission cards. An `msn:` callback goes to `onMissionAction`
// before the clarify fallback; `sendMissionCard` posts the inline keyboard. The owner check is the
// host's (apps/ethos/src/__tests__/mission-wiring.test.ts, "a non-owner tap on telegram is refused").

const mockApi = {
  setMyCommands: vi.fn().mockResolvedValue(true),
  sendMessage: vi.fn().mockResolvedValue({ message_id: 42 }),
  getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true, first_name: 'Bot', username: 'testbot' }),
};

const registeredHandlers: Record<string, ((ctx: unknown) => void)[]> = {};

vi.mock('grammy', () => {
  class MockBot {
    token = '1:fake-token';
    api = mockApi;
    on(event: string, handler: (ctx: unknown) => void) {
      if (!registeredHandlers[event]) registeredHandlers[event] = [];
      registeredHandlers[event].push(handler);
    }
    start() {
      return Promise.resolve();
    }
    stop() {
      return Promise.resolve();
    }
  }
  return { Bot: MockBot };
});

import { TelegramAdapter } from '../index';
import { loadTelegramSdk } from '../sdk';

beforeAll(async () => {
  await loadTelegramSdk();
});

beforeEach(() => {
  for (const key of Object.keys(registeredHandlers)) delete registeredHandlers[key];
  mockApi.sendMessage.mockReset().mockResolvedValue({ message_id: 42 });
});

const startAdapter = async () => {
  const adapter = new TelegramAdapter({
    token: '1:fake-token',
    botKey: 'test-bot',
    cache: new InMemoryAttachmentCache(),
  });
  await adapter.start();
  return adapter;
};

function tap(data: string, from = { id: 200 }) {
  const answerCallbackQuery = vi.fn().mockResolvedValue(undefined);
  registeredHandlers['callback_query:data']?.[0]({
    callbackQuery: { id: 'q1', data, message: { message_id: 55, chat: { id: 77 } }, from },
    answerCallbackQuery,
  });
  return answerCallbackQuery;
}

describe('msn: callback routing', () => {
  it('telegram routes msn: callbacks to missions, not clarify', async () => {
    const adapter = await startAdapter();
    const clarify = vi.fn();
    adapter.onCallbackQuery(clarify);
    const taps: Array<{ action: unknown; userId: string | undefined; chatId: string }> = [];
    adapter.onMissionAction((e) => {
      taps.push(e);
    });
    tap('msn:answer:Q-0001:1', { id: 999 });
    await vi.waitFor(() => expect(taps).toHaveLength(1));
    expect(taps[0]).toMatchObject({
      action: { verb: 'answer', target: 'Q-0001', option: 1 },
      userId: '999',
      chatId: '77',
    });
    expect(clarify).not.toHaveBeenCalled();
  });

  it('a malformed msn: payload is answered and never reaches clarify or the handler', async () => {
    const adapter = await startAdapter();
    const clarify = vi.fn();
    adapter.onCallbackQuery(clarify);
    const handler = vi.fn();
    adapter.onMissionAction(handler);
    const bad = tap('msn:answer:Q-0001:9');
    await vi.waitFor(() => expect(bad).toHaveBeenCalledWith({ text: 'Unrecognised button.' }));
    expect(handler).not.toHaveBeenCalled();
    expect(clarify).not.toHaveBeenCalled();
  });

  it('with no mission handler the tap is answered, not sent to clarify', async () => {
    const adapter = await startAdapter();
    const clarify = vi.fn();
    adapter.onCallbackQuery(clarify);
    const answered = tap('msn:pause:m1');
    await vi.waitFor(() => expect(answered).toHaveBeenCalled());
    expect(clarify).not.toHaveBeenCalled();
  });

  it('answers the spinner when the handler does not, and a failing handler cannot wedge it', async () => {
    const adapter = await startAdapter();
    adapter.onMissionAction(() => {
      throw new Error('boom');
    });
    const answered = tap('msn:skip:Q-0001');
    await vi.waitFor(() => expect(answered).toHaveBeenCalledTimes(1));
  });

  it('reply posts a follow-up in the same chat', async () => {
    const adapter = await startAdapter();
    const results: boolean[] = [];
    adapter.onMissionAction(async (e) => {
      results.push(await e.reply('Paused.'));
    });
    tap('msn:pause:m1');
    await vi.waitFor(() => expect(results).toEqual([true]));
    expect(mockApi.sendMessage).toHaveBeenCalledWith(77, 'Paused.');
  });
});

describe('sendMissionCard', () => {
  const card = {
    kind: 'question' as const,
    missionId: 'm1',
    title: 'Launch',
    headline: 'A question about Launch',
    body: ['Which store first?'],
    buttons: [
      { label: 'TestFlight', actionId: 'msn:answer:Q-0001:0', style: 'primary' as const },
      { label: 'Skip', actionId: 'msn:skip:Q-0001' },
      { label: 'Pause mission', actionId: 'msn:pause:m1' },
    ],
  };

  it('posts the inline keyboard with msn: callback data', async () => {
    const adapter = await startAdapter();
    const res = await adapter.sendMissionCard('77', card, { text: 'fallback', threadId: '5' });
    expect(res).toEqual({ ok: true, messageId: '42' });
    const [chat, text, opts] = mockApi.sendMessage.mock.calls[0] as [
      number,
      string,
      {
        reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
        message_thread_id: number;
      },
    ];
    expect(chat).toBe(77);
    expect(text).toContain('A question about Launch');
    expect(opts.message_thread_id).toBe(5);
    expect(opts.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual([
      'msn:answer:Q-0001:0',
      'msn:skip:Q-0001',
      'msn:pause:m1',
    ]);
  });

  it('a card with no buttons goes out without a keyboard', async () => {
    const adapter = await startAdapter();
    await adapter.sendMissionCard('77', { ...card, buttons: [] }, { text: 'fallback' });
    const opts = mockApi.sendMessage.mock.calls[0]?.[2] as { reply_markup?: unknown };
    expect(opts.reply_markup).toBeUndefined();
  });

  it('a card Telegram refuses is reported as a failure the ledger can retry', async () => {
    const adapter = await startAdapter();
    mockApi.sendMessage.mockRejectedValueOnce(new Error('network'));
    const res = await adapter.sendMissionCard('77', card, { text: 'fallback' });
    expect(res.ok).toBe(false);
  });
});
