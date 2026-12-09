// Task 2.6b: one mission card, every platform. The same shared card (`buildMissionCard`) is rendered
// by the Slack, Telegram and Discord adapters as buttons and by the text fallback on every
// platform; a web-only approval never gets an allow button on any of them, and model-written text
// is neutralised per platform.

import { DiscordAdapter, loadDiscordSdk } from '@ethosagent/platform-discord';
import { loadSlackSdk, missionCardBlocks, SlackAdapter } from '@ethosagent/platform-slack';
import { missionCardMessage } from '@ethosagent/platform-telegram';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { questionText } from '../compose-missions-questions';
import { buildMissionCard, type MissionCardInput } from '../mission-exports';

beforeAll(async () => {
  await loadDiscordSdk();
  await loadSlackSdk();
});

const PLATFORMS = ['slack', 'telegram', 'discord', 'whatsapp', 'email'] as const;

const webOnly = {
  kind: 'question' as const,
  missionId: 'm1',
  title: 'Habit Coach',
  questionId: 'q1',
  text: 'May I run terminal with a very long command?',
  options: [{ label: 'Allow once' }, { label: 'Do not allow' }],
  parkedItem: 'Add a streak counter',
  hideOptions: [0],
};

const ALLOW = 'msn:answer:q1:0';

async function discordIds(card: ReturnType<typeof buildMissionCard>): Promise<string[]> {
  const adapter = new DiscordAdapter({ token: 'fake-token', botKey: 'test-bot' });
  const send = vi.fn(async (_p: unknown) => ({ id: 'm1' }));
  (adapter as unknown as { client: unknown }).client = {
    channels: { fetch: async () => ({ send }) },
  };
  await adapter.sendMissionCard('c1', card, { text: 't' });
  const payload = send.mock.calls[0]?.[0] as {
    components: Array<{ components: Array<{ data: { custom_id: string } }> }>;
  };
  return payload.components.flatMap((r) => r.components.map((b) => b.data.custom_id));
}

describe('a web-only card shows no allow button', () => {
  const card = buildMissionCard(webOnly);

  it('on the shared card, and so on every renderer built from it', async () => {
    expect(card.buttons.map((b) => b.actionId)).not.toContain(ALLOW);
    const slack = missionCardBlocks(card).flatMap((b) =>
      b.type === 'actions' ? (b.elements as Array<{ action_id: string }>) : [],
    );
    expect(slack.map((b) => b.action_id)).not.toContain(ALLOW);
    expect(slack.map((b) => b.action_id)).toContain('msn:answer:q1:1');
    const telegram = missionCardMessage(card).rows.flat();
    expect(telegram.map((b) => b.data)).not.toContain(ALLOW);
    expect(telegram.map((b) => b.data)).toContain('msn:answer:q1:1');
    const discord = await discordIds(card);
    expect(discord).not.toContain(ALLOW);
    expect(discord).toContain('msn:answer:q1:1');
  });

  it.each(PLATFORMS)('%s: the text fallback offers no allow option and names the web page', (p) => {
    const text = questionText(webOnly, p);
    expect(text).toContain('1: Do not allow');
    expect(text).not.toContain('0: Allow once');
    expect(text).toContain('approve on the web page');
    expect(text).toContain('ethos missions answer m1 q1');
  });
});

describe('the waiting sentence names the parked item and says the rest continues', () => {
  const sentence = 'Waiting on this: Add a streak counter. The rest keeps going.';

  it('on the card body', () => {
    expect(buildMissionCard(webOnly).body).toContain(sentence);
  });

  it.each(PLATFORMS)('%s: and in the text fallback', (p) => {
    expect(questionText(webOnly, p)).toContain(sentence);
  });
});

describe('the Undo button on an FYI targets the fyiId', () => {
  const fyi: MissionCardInput = {
    kind: 'fyi',
    missionId: 'm1',
    title: 'Habit Coach',
    text: 'Pick a store',
    decided: 'TestFlight',
    undoActionId: 'act-7',
    fyiId: 'fyi-3',
  };

  it('on the shared card and on each button renderer', async () => {
    const card = buildMissionCard(fyi);
    const undo = card.buttons.find((b) => b.label === 'Undo');
    expect(undo?.actionId).toBe('msn:undo:fyi-3');
    expect(
      missionCardMessage(card)
        .rows.flat()
        .map((b) => b.data),
    ).toContain('msn:undo:fyi-3');
    expect(await discordIds(card)).toContain('msn:undo:fyi-3');
    expect(JSON.stringify(missionCardBlocks(card))).toContain('msn:undo:fyi-3');
  });
});

describe('the text fallback is escaped per platform', () => {
  const hostile = {
    ...webOnly,
    hideOptions: undefined,
    text: 'run <@U1> & @everyone *bold* _it_ ```x``` [a](http://b)',
  };

  it.each(PLATFORMS)('%s: the model text sits inside one code block', (p) => {
    const text = questionText(hostile, p);
    expect(text.startsWith('```\n')).toBe(true);
    expect(text.split('```')).toHaveLength(3);
  });

  // The composed text is raw: `toNativeMarkdown` (extensions/platform-slack/src/format.ts), run by
  // `SlackAdapter.postBlocks` and `send`, escapes `& < >` once, code blocks included.
  it('slack: the composed text carries no entities of its own', () => {
    const text = questionText({ ...hostile, text: '<!channel> a && b > out' }, 'slack');
    expect(text).toContain('<!channel> a && b > out');
    expect(text).not.toContain('&amp;');
    expect(text).not.toContain('&lt;');
  });

  it('slack: <!channel> reaches Slack as &lt;!channel&gt; exactly once, and a && b > out is not double-escaped', async () => {
    const adapter = new SlackAdapter({
      botToken: 'xoxb-fake',
      appToken: 'xapp-fake',
      signingSecret: 'sig-fake',
      botKey: 'bot-1',
    });
    // A fake client that records `chat.postMessage`: what Slack would be sent.
    const postMessage = vi.fn(async (_p: unknown) => ({ ok: true, ts: '9.9' }));
    (adapter as unknown as { client: unknown }).client = { chat: { postMessage } };
    const fallbackText = questionText({ ...hostile, text: '<!channel> a && b > out' }, 'slack');
    await adapter.sendMissionCard('C1', buildMissionCard(hostile), { text: fallbackText });
    const sent = postMessage.mock.calls[0]?.[0] as { text: string };
    expect(sent.text).toContain('&lt;!channel&gt; a &amp;&amp; b &gt; out');
    expect(sent.text).not.toContain('&amp;lt;');
    expect(sent.text).not.toContain('&amp;amp;');
    expect(sent.text).not.toContain('&amp;gt;');
    expect(sent.text).not.toContain('<!channel>');
  });
});
