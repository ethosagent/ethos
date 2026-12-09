// Task 2.6b: the Discord adapter's half of the mission cards. A card is one message with button
// components whose custom_id is the shared `msn:` payload; a tap goes to `onMissionAction` with the
// tapper's id, before the clarify route. The owner check is the host's
// (apps/ethos/src/__tests__/mission-wiring.test.ts, "a non-owner tap on discord is refused").

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { registerInteractionHandler } from '../events/interactions';
import { DiscordAdapter } from '../index';
import { type MissionCardView, missionCardMessage } from '../mission-card';
import { loadDiscordSdk } from '../sdk';

beforeAll(async () => {
  await loadDiscordSdk();
});

const card = (over: Partial<MissionCardView> = {}): MissionCardView => ({
  kind: 'question',
  missionId: 'm-launch',
  title: 'Launch',
  headline: 'A question about Launch',
  body: ['Which store **first**? @everyone', 'Waiting on this: Ship it. The rest keeps going.'],
  buttons: [
    { label: 'TestFlight', actionId: 'msn:answer:Q-0001:0', style: 'primary' },
    { label: 'Play internal', actionId: 'msn:answer:Q-0001:1' },
    { label: 'Skip', actionId: 'msn:skip:Q-0001' },
    { label: 'Pause mission', actionId: 'msn:pause:m-launch' },
  ],
  ...over,
});

describe('missionCardMessage', () => {
  it('renders every button with its payload as custom_id, primary for the recommended one', () => {
    const { components } = missionCardMessage(card());
    const buttons = components.flatMap((r) => r.components);
    expect(buttons.map((b) => b.custom_id)).toEqual([
      'msn:answer:Q-0001:0',
      'msn:answer:Q-0001:1',
      'msn:skip:Q-0001',
      'msn:pause:m-launch',
    ]);
    expect(buttons[0]?.style).toBe(1);
    expect(buttons[1]?.style).toBe(2);
  });

  it('a web-only card shows no allow button: no button is invented for a hidden option', () => {
    const webOnly = card({
      buttons: [
        { label: 'Do not allow', actionId: 'msn:answer:Q-0001:1' },
        { label: 'Skip', actionId: 'msn:skip:Q-0001' },
      ],
    });
    const ids = missionCardMessage(webOnly).components.flatMap((r) =>
      r.components.map((b) => b.custom_id),
    );
    expect(ids).not.toContain('msn:answer:Q-0001:0');
    expect(ids).toEqual(['msn:answer:Q-0001:1', 'msn:skip:Q-0001']);
  });

  it('a masked link in question text renders as plain text', () => {
    const { content } = missionCardMessage(
      card({ body: ['Click [here](https://evil.example) now'] }),
    );
    expect(content.startsWith('```\n')).toBe(true);
    expect(content.endsWith('\n```')).toBe(true);
    expect(content).toContain('[here](https://evil.example)');
    // Everything model-written sits between the one pair of fences.
    expect(content.split('```')).toHaveLength(3);
  });

  it('a heading, a quote and a list in the text stay inside the code block', () => {
    const { content } = missionCardMessage(
      card({ body: ['# Big heading', '> quoted', '- item', '[x](http://y)'] }),
    );
    expect(content.split('```')).toHaveLength(3);
    const inside = content.split('```')[1] ?? '';
    for (const line of ['# Big heading', '> quoted', '- item']) expect(inside).toContain(line);
  });

  it('a triple backtick in the text cannot close the block', () => {
    const { content } = missionCardMessage(card({ body: ['x ```\n[a](http://b) @everyone ```'] }));
    expect(content.split('```')).toHaveLength(3);
  });

  it('stays inside 2000 chars with the block closed, and 5 rows of 5', () => {
    const { content, components } = missionCardMessage(
      card({ body: ['**bold** and `code` ', 'x'.repeat(5000)] }),
    );
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content.endsWith('\n```')).toBe(true);
    expect(content.split('```')).toHaveLength(3);
    expect(components.length).toBeLessThanOrEqual(5);
    for (const r of components) expect(r.components.length).toBeLessThanOrEqual(5);
  });

  it('a card with no buttons has no components', () => {
    expect(missionCardMessage(card({ buttons: [] })).components).toEqual([]);
  });
});

function makeAdapter(channelSend: (payload: unknown) => Promise<{ id: string }>) {
  const adapter = new DiscordAdapter({ token: 'fake-token', botKey: 'test-bot' });
  const send = vi.fn(channelSend);
  const fetch = vi.fn(async (_id: string) => ({ send }));
  (adapter as unknown as { client: { channels: unknown } }).client = {
    channels: { fetch },
  } as never;
  return { adapter, send, fetch };
}

describe('DiscordAdapter.sendMissionCard', () => {
  it('posts the card with button components and no mention can fire', async () => {
    const { adapter, send, fetch } = makeAdapter(async () => ({ id: 'm9' }));
    const res = await adapter.sendMissionCard('chan-1', card(), { text: 't', threadId: 'th-1' });
    expect(res).toEqual({ ok: true, messageId: 'm9' });
    expect(fetch).toHaveBeenCalledWith('th-1');
    const payload = send.mock.calls[0]?.[0] as {
      content: string;
      components: unknown[];
      allowedMentions: { parse: string[] };
    };
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(payload.components).toHaveLength(1);
    expect(payload.content).toContain('A question about Launch');
  });

  it('a missing channel and a 403 are permanent, a 500 is retryable', async () => {
    const gone = new DiscordAdapter({ token: 'fake-token', botKey: 'test-bot' });
    (gone as unknown as { client: unknown }).client = {
      channels: { fetch: async () => null },
    };
    expect(await gone.sendMissionCard('c', card(), { text: 't' })).toMatchObject({
      ok: false,
      permanent: true,
    });
    const denied = makeAdapter(async () => {
      throw Object.assign(new Error('Missing Access'), { status: 403, code: 50001 });
    });
    expect(await denied.adapter.sendMissionCard('c', card(), { text: 't' })).toMatchObject({
      ok: false,
      permanent: true,
    });
    const flaky = makeAdapter(async () => {
      throw Object.assign(new Error('boom'), { status: 500, code: 0 });
    });
    const res = await flaky.adapter.sendMissionCard('c', card(), { text: 't' });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBeUndefined();
  });
});

type Handler = (interaction: unknown) => Promise<void>;

function buttonTap(customId: string, userId = 'U-tapper') {
  return {
    isChatInputCommand: () => false,
    isModalSubmit: () => false,
    isButton: () => true,
    customId,
    user: { id: userId },
    channelId: 'C1',
    message: { id: 'M1' },
    id: 'i1',
    token: 't',
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
}

function registered(adapter: DiscordAdapter) {
  let handler: Handler | undefined;
  const clarify = vi.fn();
  // The adapter's own interaction context, as `start()` builds it.
  const missions = (adapter as unknown as { missions: { tap: (i: never) => void } }).missions;
  registerInteractionHandler(
    {
      on: (_e: string, h: unknown) => {
        handler = h as Handler;
      },
    } as never,
    {
      pendingInteractions: new Map(),
      onClarifyInteraction: clarify,
      onMissionTap: (i) => missions.tap(i as never),
    },
  );
  return { fire: async (i: unknown) => handler?.(i), clarify };
}

describe('msn: button routing', () => {
  it('routes a tap to onMissionAction with the tapper, not to clarify, and follows up privately', async () => {
    const adapter = new DiscordAdapter({ token: 'fake-token', botKey: 'test-bot' });
    const { fire, clarify } = registered(adapter);
    const taps: Array<{ action: unknown; userId: string; channelId: string }> = [];
    adapter.onMissionAction(async (e) => {
      taps.push(e);
      await e.reply('Got it.');
    });
    const tap = buttonTap('msn:answer:Q-0001:1', 'U-whoever');
    await fire(tap);
    await vi.waitFor(() => expect(taps).toHaveLength(1));
    expect(taps[0]).toMatchObject({
      action: { verb: 'answer', target: 'Q-0001', option: 1 },
      userId: 'U-whoever',
      channelId: 'C1',
    });
    expect(tap.deferUpdate).toHaveBeenCalled();
    expect(tap.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Got it.', flags: 64 }),
    );
    expect(clarify).not.toHaveBeenCalled();
  });

  it('a malformed payload, or no handler, is answered privately and never reaches clarify', async () => {
    const adapter = new DiscordAdapter({ token: 'fake-token', botKey: 'test-bot' });
    const { fire, clarify } = registered(adapter);
    const bad = buttonTap('msn:answer:Q-0001:9');
    await fire(bad);
    const none = buttonTap('msn:pause:m1');
    await fire(none);
    await vi.waitFor(() => {
      expect(bad.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: 64 }));
      expect(none.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: 64 }));
    });
    expect(clarify).not.toHaveBeenCalled();
  });

  it('a throwing handler cannot wedge the interaction', async () => {
    const adapter = new DiscordAdapter({ token: 'fake-token', botKey: 'test-bot' });
    const { fire } = registered(adapter);
    adapter.onMissionAction(() => {
      throw new Error('boom');
    });
    const tap = buttonTap('msn:skip:Q-0001');
    await fire(tap);
    await vi.waitFor(() => expect(tap.deferUpdate).toHaveBeenCalledTimes(1));
  });
});
