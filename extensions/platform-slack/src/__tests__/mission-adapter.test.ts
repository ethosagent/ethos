// Task 2.6b: the Slack adapter's half of the mission cards. `onMissionAction` receives an `msn:`
// button tap with the tapping user (the host's mission wiring decides whether that user may act,
// apps/ethos/src/__tests__/mission-wiring.test.ts, "a non-owner tap on slack is refused"), and
// `sendMissionCard` posts the Block Kit card the gateway hands it.

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MissionActionEvent } from '../interactions/mission';
import { loadSlackSdk } from '../sdk';

beforeAll(async () => {
  await loadSlackSdk();
});

const postEphemeral = vi.fn();
const postMessage = vi.fn();
const actionHandlers: Array<[string | RegExp, (args: unknown) => Promise<void>]> = [];

vi.mock('@slack/bolt', () => {
  class App {
    client = {
      chat: { postMessage, update: vi.fn(), postEphemeral },
      auth: { test: vi.fn().mockResolvedValue({ user_id: 'UBOT' }) },
      views: { open: vi.fn() },
    };
    async start() {}
    async stop() {}
    command() {}
    event() {}
    message() {}
    view() {}
    action(id: string | RegExp, handler: (args: unknown) => Promise<void>) {
      actionHandlers.push([id, handler]);
    }
  }
  return { default: { App } };
});

const { SlackAdapter } = await import('../adapter');

beforeEach(() => {
  actionHandlers.length = 0;
  postEphemeral.mockReset().mockResolvedValue({ ok: true });
  postMessage.mockReset().mockResolvedValue({ ok: true, ts: '9.9' });
});

const adapter = () =>
  new SlackAdapter({
    botToken: 'xoxb-fake',
    appToken: 'xapp-fake',
    signingSecret: 'sig-fake',
    botKey: 'bot-1',
  });

const fire = async (actionId: string, user = 'U1') => {
  const entry = actionHandlers.find(([id]) => id instanceof RegExp && id.test(actionId));
  await entry?.[1]({
    ack: async () => {},
    body: { user: { id: user }, channel: { id: 'C1' }, message: { ts: '1.2' } },
    action: { action_id: actionId },
  });
};

const card = {
  kind: 'question' as const,
  missionId: 'm-launch',
  title: 'Launch',
  headline: 'A question about Launch',
  body: ['Which store <@U1> first?'],
  buttons: [
    { label: 'TestFlight', actionId: 'msn:answer:Q-0001:0', style: 'primary' as const },
    { label: 'Skip', actionId: 'msn:skip:Q-0001' },
  ],
};

describe('msn: button routing', () => {
  it('routes a tap with the tapper, and replies to the tapper only', async () => {
    const a = adapter();
    await a.start();
    const taps: MissionActionEvent[] = [];
    a.onMissionAction(async (e) => {
      taps.push(e);
      await e.reply('done');
    });
    await fire('msn:answer:Q-0001:1', 'UWHOEVER');
    expect(taps).toHaveLength(1);
    expect(taps[0]).toMatchObject({
      action: { verb: 'answer', target: 'Q-0001', option: 1 },
      userId: 'UWHOEVER',
      channelId: 'C1',
    });
    expect(postEphemeral).toHaveBeenCalledWith({ channel: 'C1', user: 'UWHOEVER', text: 'done' });
  });

  it('drops a malformed id, does nothing without a handler, and does not reach init: handlers', async () => {
    const a = adapter();
    await a.start();
    const taps: MissionActionEvent[] = [];
    await fire('msn:answer:Q-0001:9');
    a.onMissionAction((e) => void taps.push(e));
    await fire('msn:answer:Q-0001:9');
    await fire('msn:nope:Q-0001');
    expect(taps).toHaveLength(0);
  });
});

describe('sendMissionCard', () => {
  it('posts the blocks with the msn: ids, no link names, and the text as the alt', async () => {
    const a = adapter();
    const res = await a.sendMissionCard('C1', card, {
      text: 'A question about Launch',
      threadId: '5.5',
    });
    expect(res).toEqual({ ok: true, messageId: '9.9' });
    const arg = postMessage.mock.calls[0]?.[0] as {
      blocks: Array<{ type: string; elements?: Array<{ action_id: string }> }>;
      link_names: boolean;
      thread_ts: string;
    };
    expect(arg.link_names).toBe(false);
    expect(arg.thread_ts).toBe('5.5');
    const ids = arg.blocks.flatMap((b) => b.elements?.map((e) => e.action_id) ?? []);
    expect(ids).toEqual(['msn:answer:Q-0001:0', 'msn:skip:Q-0001']);
    expect(JSON.stringify(arg.blocks)).not.toContain('<@U1>');
  });

  it('a card Slack refuses by shape is sent once as text, not retried', async () => {
    const a = adapter();
    postMessage
      .mockRejectedValueOnce(Object.assign(new Error('bad'), { data: { error: 'invalid_blocks' } }))
      .mockResolvedValueOnce({ ok: true, ts: '7.7' });
    const res = await a.sendMissionCard('C1', card, { text: 'plain fallback' });
    expect(res.ok).toBe(true);
    expect(postMessage).toHaveBeenCalledTimes(2);
    const second = postMessage.mock.calls[1]?.[0] as { blocks?: unknown } | undefined;
    expect(second).toBeDefined();
    expect(second?.blocks).toBeUndefined();
  });

  it('a transient failure is reported, not hidden', async () => {
    const a = adapter();
    postMessage.mockRejectedValueOnce(new Error('network'));
    const res = await a.sendMissionCard('C1', card, { text: 'x' });
    expect(res.ok).toBe(false);
    expect(postMessage).toHaveBeenCalledTimes(1);
  });
});
