import { describe, expect, it } from 'vitest';
import {
  buildMissionCard,
  isMissionCardAdapter,
  MISSION_ACTION_PREFIX,
  type MissionCard,
  type MissionCardInput,
  missionActionId,
  missionCardText,
  parseMissionAction,
} from '../mission-card';

const BANNED = [
  'YOLO',
  'L0',
  'L1',
  'L2',
  'L3',
  'L4',
  'Think',
  'Act',
  'Tell',
  'grant',
  'ledger',
  'charter',
];

// MSN-004: a bidi override or zero-width character in model text cannot reach a card line.
// Enforcer: `clip` (../mission-card.ts), which `buildMissionCard` runs every line through.
describe('buildMissionCard format characters (MSN-004)', () => {
  it.each(['‮', '​'])('a question line, title and button label drop U+%s', (ch) => {
    const card = buildMissionCard({
      kind: 'question',
      missionId: 'm1',
      title: `Launch${ch}app`,
      questionId: 'Q-0001',
      text: `Push to${ch}origin?`,
      options: [{ label: `Yes${ch}now` }],
      parkedItem: `item${ch}x`,
    });
    expect(JSON.stringify(card)).not.toContain(ch);
    expect(card.body[0]).toBe('Push to origin?');
  });
});

const FIXTURES: Record<string, MissionCardInput> = {
  question: {
    kind: 'question',
    missionId: 'm-launch',
    title: 'Launch the app',
    questionId: 'Q-0001',
    text: 'Which store should the first build go to?',
    options: [{ label: 'TestFlight' }, { label: 'Play internal' }],
    recommended: 0,
    parkedItem: 'Ship the first build',
  },
  fyi: {
    kind: 'fyi',
    missionId: 'm-launch',
    title: 'Launch the app',
    text: 'Which store should the first build go to?',
    decided: 'TestFlight',
    reasoning: 'It is the cheaper first step.',
    undoActionId: 'ACT-0007',
  },
  report: {
    kind: 'report',
    missionId: 'm-launch',
    title: 'Launch the app',
    headline: 'Two items done, one waiting',
    lines: ['Opened the pull request.', 'Spent $0.40 today.'],
  },
  milestone: {
    kind: 'milestone',
    missionId: 'm-launch',
    title: 'Launch the app',
    text: 'First build is in review.',
  },
};

const ids = (c: MissionCard) => c.buttons.map((b) => b.actionId);

describe('mission card model', () => {
  it('builds each kind with the expected actions', () => {
    expect(ids(buildMissionCard(FIXTURES.question as MissionCardInput))).toEqual([
      'msn:answer:Q-0001:0',
      'msn:answer:Q-0001:1',
      'msn:skip:Q-0001',
      'msn:pause:m-launch',
    ]);
    expect(ids(buildMissionCard(FIXTURES.fyi as MissionCardInput))).toEqual([
      'msn:undo:ACT-0007',
      'msn:pause:m-launch',
    ]);
    expect(ids(buildMissionCard(FIXTURES.report as MissionCardInput))).toEqual([
      'msn:pause:m-launch',
    ]);
    expect(ids(buildMissionCard(FIXTURES.milestone as MissionCardInput))).toEqual([
      'msn:pause:m-launch',
    ]);
  });

  it('a recommended option is the primary button; pause is never primary', () => {
    const c = buildMissionCard(FIXTURES.question as MissionCardInput);
    expect(c.buttons.map((b) => b.style)).toEqual(['primary', undefined, undefined, undefined]);
  });

  it('payload round-trips for every verb', () => {
    for (const a of [
      { verb: 'answer', target: 'Q-0001', option: 3 },
      { verb: 'skip', target: 'Q-0001' },
      { verb: 'pause', target: 'm-launch' },
      { verb: 'undo', target: 'ACT-0007' },
    ] as const) {
      const id = missionActionId(a);
      if (id === null) throw new Error(`missionActionId returned null for ${a.verb}`);
      expect(parseMissionAction(id)).toEqual(a);
    }
    expect(MISSION_ACTION_PREFIX).toBe('msn');
  });

  it('malformed payloads parse to null, never throw', () => {
    for (const bad of [
      '',
      'init:approve:EXP-1',
      'msn:answer:Q-1',
      'msn:answer:Q-1:x',
      'msn:answer:Q-1:99',
      'msn:skip:Q-1:0',
      'msn:nuke:Q-1',
      'msn:pause:has space',
      'msn:pause:',
      `msn:pause:${'x'.repeat(65)}`,
    ]) {
      expect(parseMissionAction(bad), bad).toBeNull();
    }
  });

  it('an id that cannot be encoded gets no button, never a truncated one', () => {
    const c = buildMissionCard({
      ...(FIXTURES.question as Extract<MissionCardInput, { kind: 'question' }>),
      questionId: 'bad id',
      missionId: 'm-launch',
    });
    expect(ids(c)).toEqual(['msn:pause:m-launch']);
  });

  it('caps options at four and long text at the line cap', () => {
    const c = buildMissionCard({
      ...(FIXTURES.question as Extract<MissionCardInput, { kind: 'question' }>),
      text: 'q'.repeat(2000),
      options: Array.from({ length: 9 }, (_, i) => ({ label: `option ${i}` })),
    });
    expect(c.buttons.filter((b) => b.actionId.startsWith('msn:answer')).length).toBe(4);
    expect(c.body.every((l) => l.length <= 301)).toBe(true);
  });

  it('default copy has no internal word on any card kind', () => {
    for (const [name, input] of Object.entries(FIXTURES)) {
      const c = buildMissionCard(input);
      const all = [
        c.headline,
        ...c.body,
        c.footer ?? '',
        ...c.buttons.map((b) => b.label),
        missionCardText(c),
      ].join('\n');
      for (const w of BANNED) expect(all.includes(w), `${name} has ${w}`).toBe(false);
    }
  });

  it('plain text fallback carries headline and body', () => {
    const t = missionCardText(buildMissionCard(FIXTURES.fyi as MissionCardInput));
    expect(t).toContain('TestFlight');
    expect(t).toContain('Launch the app');
  });

  it('isMissionCardAdapter detects the structural port', () => {
    expect(isMissionCardAdapter({ sendMissionCard: async () => ({}) } as never)).toBe(true);
    expect(isMissionCardAdapter({} as never)).toBe(false);
  });
});
