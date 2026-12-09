// Pure-builder tests for the mission card Block Kit blocks and the tap payload parser.

import { describe, expect, it } from 'vitest';
import { type MissionCardView, missionCardBlocks } from '../blocks/mission';
import { parseMissionAction, toMissionAction } from '../interactions/mission';

const card = (over: Partial<MissionCardView> = {}): MissionCardView => ({
  kind: 'question',
  missionId: 'm-launch',
  title: 'Launch the app',
  headline: 'A question about Launch the app',
  body: [
    'Which store <@U1> first?',
    'Waiting on this: Ship the first build. The rest keeps going.',
  ],
  buttons: [
    { label: 'TestFlight', actionId: 'msn:answer:Q-0001:0', style: 'primary' },
    { label: 'Play internal', actionId: 'msn:answer:Q-0001:1' },
    { label: 'Skip', actionId: 'msn:skip:Q-0001' },
    { label: 'Pause mission', actionId: 'msn:pause:m-launch' },
  ],
  ...over,
});

type Btn = { action_id: string; value: string; text: { text: string }; style?: string };
const buttons = (blocks: ReturnType<typeof missionCardBlocks>): Btn[] =>
  blocks.flatMap((b) => (b.type === 'actions' ? (b.elements as Btn[]) : []));

describe('mission card blocks', () => {
  it('renders header, body and one actions block', () => {
    const blocks = missionCardBlocks(card());
    expect(blocks.map((b) => b.type)).toEqual(['header', 'section', 'actions']);
    expect(buttons(blocks).map((b) => b.text.text)).toEqual([
      'TestFlight',
      'Play internal',
      'Skip',
      'Pause mission',
    ]);
    expect(buttons(blocks)[0]?.style).toBe('primary');
  });

  it('every button carries the payload as action_id and value, and it parses back', () => {
    for (const b of buttons(missionCardBlocks(card()))) {
      expect(b.value).toBe(b.action_id);
      expect(parseMissionAction(b.value)).not.toBeNull();
    }
    expect(parseMissionAction('msn:answer:Q-0001:1')).toEqual({
      verb: 'answer',
      target: 'Q-0001',
      option: 1,
    });
  });

  it('escapes model-written text so it cannot inject a mention', () => {
    expect(JSON.stringify(missionCardBlocks(card()))).not.toContain('<@U1>');
  });

  it('holds Slack limits: header 150, section 3000 after escaping, button 75', () => {
    const blocks = missionCardBlocks(
      card({
        headline: 'h'.repeat(400),
        body: ['<&>'.repeat(2000)],
        buttons: [{ label: 'b'.repeat(200), actionId: 'msn:pause:m-launch' }],
      }),
    );
    const head = blocks[0]?.text as { text: string };
    const sec = blocks[1]?.text as { text: string };
    expect(head.text.length).toBeLessThanOrEqual(150);
    expect(sec.text.length).toBeLessThanOrEqual(3000);
    expect(sec.text).not.toMatch(/&[a-z]*…$/);
    expect(buttons(blocks)[0]?.text.text.length).toBeLessThanOrEqual(75);
  });

  it('never emits more than 25 buttons or 50 blocks', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      label: `b${i}`,
      actionId: `msn:pause:m-${i}`,
    }));
    const blocks = missionCardBlocks(card({ buttons: many, footer: 'You can undo this.' }));
    expect(buttons(blocks).length).toBe(25);
    expect(blocks.length).toBeLessThanOrEqual(50);
  });

  it('a card with no buttons has no actions block; a footer becomes context', () => {
    const blocks = missionCardBlocks(card({ buttons: [], footer: 'You can undo this.' }));
    expect(blocks.map((b) => b.type)).toEqual(['header', 'section', 'context']);
  });
});

describe('mission tap payload', () => {
  it('drops malformed payloads', () => {
    for (const bad of [
      '',
      'init:approve:EXP-1',
      'msn:answer:Q-1',
      'msn:answer:Q-1:9',
      'msn:nuke:x',
    ]) {
      expect(parseMissionAction(bad), bad).toBeNull();
    }
  });

  it('toMissionAction needs a user and a well-formed id', async () => {
    const reply = async () => true;
    const ok = toMissionAction(
      { actionId: 'msn:pause:m-launch', userId: 'U9', channelId: 'C1', messageTs: '1.2' },
      reply,
    );
    expect(ok?.action).toEqual({ verb: 'pause', target: 'm-launch' });
    expect(
      toMissionAction(
        { actionId: 'msn:pause:m-launch', userId: '', channelId: 'C1', messageTs: '1' },
        reply,
      ),
    ).toBeNull();
    expect(
      toMissionAction({ actionId: 'junk', userId: 'U9', channelId: 'C1', messageTs: '1' }, reply),
    ).toBeNull();
  });
});
