import { describe, expect, it } from 'vitest';
import { type MissionCardView, missionCardMessage, parseMissionAction } from '../mission-card';

const question: MissionCardView = {
  kind: 'question',
  missionId: 'm-launch',
  title: 'Launch the app',
  headline: 'A question about Launch the app',
  body: ['Which store first?', 'Waiting on this: Ship the first build. The rest keeps going.'],
  buttons: [
    { label: 'TestFlight', actionId: 'msn:answer:Q-0001:0', style: 'primary' },
    { label: 'Play internal', actionId: 'msn:answer:Q-0001:1' },
    { label: 'Skip', actionId: 'msn:skip:Q-0001' },
    { label: 'Pause mission', actionId: 'msn:pause:m-launch' },
  ],
};

const fyi: MissionCardView = {
  kind: 'fyi',
  missionId: 'm-launch',
  title: 'Launch the app',
  headline: 'Decided for you on Launch the app',
  body: ['Which store first?', 'Chose: TestFlight', 'Why: cheaper first step.'],
  footer: 'You can undo this.',
  buttons: [
    { label: 'Undo', actionId: 'msn:undo:ACT-0007' },
    { label: 'Pause mission', actionId: 'msn:pause:m-launch' },
  ],
};

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('telegram mission card', () => {
  it('renders each kind from fixtures', () => {
    const q = missionCardMessage(question);
    expect(q.text).toContain('A question about Launch the app');
    expect(q.rows.map((r) => r.map((b) => b.label))).toEqual([
      ['TestFlight', 'Play internal'],
      ['Skip', 'Pause mission'],
    ]);
    const f = missionCardMessage(fyi);
    expect(f.text).toContain('You can undo this.');
    expect(f.rows.flat().map((b) => b.data)).toEqual(['msn:undo:ACT-0007', 'msn:pause:m-launch']);
    const r = missionCardMessage({
      ...fyi,
      kind: 'report',
      headline: 'Two items done',
      body: ['Opened the pull request.'],
      footer: undefined,
      buttons: [{ label: 'Pause mission', actionId: 'msn:pause:m-launch' }],
    });
    expect(r.text).toBe('Two items done\n\nOpened the pull request.');
  });

  it('callback_data is at most 64 bytes and parses back', () => {
    for (const b of missionCardMessage(question).rows.flat()) {
      expect(bytes(b.data)).toBeLessThanOrEqual(64);
      expect(parseMissionAction(b.data)).not.toBeNull();
    }
  });

  it('an over-long id gets no button, never a truncated one, and the card names the CLI', () => {
    const long = 'x'.repeat(60);
    const msg = missionCardMessage({
      ...question,
      buttons: [
        { label: 'Skip', actionId: `msn:skip:${long}` },
        { label: 'Pause mission', actionId: 'msn:pause:m-launch' },
      ],
    });
    expect(msg.rows.flat().map((b) => b.data)).toEqual(['msn:pause:m-launch']);
    expect(msg.text).toContain('Use: ethos missions show m-launch');
  });

  it('keeps the text under the 4096 limit', () => {
    const msg = missionCardMessage({ ...question, body: ['y'.repeat(9000)] });
    expect(msg.text.length).toBeLessThanOrEqual(4096);
  });

  it('round-trips the payload and drops malformed ones', () => {
    expect(parseMissionAction('msn:answer:Q-0001:3')).toEqual({
      verb: 'answer',
      target: 'Q-0001',
      option: 3,
    });
    expect(parseMissionAction('msn:undo:ACT-0007')).toEqual({ verb: 'undo', target: 'ACT-0007' });
    for (const bad of ['', 'init:park:EXP-1', 'msn:answer:Q-1', 'msn:answer:Q-1:9', 'msn:x:y']) {
      expect(parseMissionAction(bad), bad).toBeNull();
    }
  });
});
