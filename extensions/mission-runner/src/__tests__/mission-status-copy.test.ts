import { describe, expect, it } from 'vitest';
import { BLOCKED_CODES, blockedCopy } from '../tell/blocked';
import { type MissionStatusInput, renderMissionStatus, renderNoMission } from '../tell/status';

const NAME = 'Habit Coach';
const person = { name: NAME };

const mission = (
  over: Partial<MissionStatusInput['mission']> = {},
): MissionStatusInput['mission'] => ({
  title: 'Launch the app',
  state: 'active',
  level: 0,
  pausedReason: null,
  pausedReasonCode: null,
  stopReason: null,
  stopReasonCode: null,
  personalityId: 'habit-coach',
  ...over,
});

const row = (
  over: Partial<MissionStatusInput> = {},
  m: Partial<MissionStatusInput['mission']> = {},
) => renderMissionStatus({ mission: mission(m), personality: person, ...over });

// One case per row of the plan's status table ("How the user uses it"): sentence, then verb.
const CASES: Array<{
  name: string;
  got: ReturnType<typeof renderMissionStatus>;
  sentence: string;
  verb: string | null;
}> = [
  {
    name: 'no missions on this personality',
    got: renderNoMission(person),
    sentence: 'Habit Coach has no mission.',
    verb: 'New mission',
  },
  {
    name: 'draft',
    got: row({}, { state: 'draft' }),
    sentence: 'Launch the app is a draft. Habit Coach has not started.',
    verb: 'Start',
  },
  {
    name: 'active, plans only',
    got: row(),
    sentence: 'Habit Coach is planning Launch the app. Nothing is shipped.',
    verb: 'Review ideas',
  },
  {
    name: 'active, working',
    got: row({ last: 'Close PR #12', next: 'Add sign-up' }, { level: 1 }),
    sentence: 'Habit Coach is building Launch the app. Last: Close PR #12. Next: Add sign-up.',
    verb: 'Pause',
  },
  {
    name: 'waiting on the owner',
    got: row({ waitingOn: 'Which logo?' }),
    sentence:
      'Habit Coach is waiting on you: Which logo?. This stays parked until you answer. The rest continues.',
    verb: 'Answer',
  },
  {
    name: 'paused by the owner',
    got: row({}, { state: 'paused', pausedReasonCode: 'owner_paused', pausedReason: 'travelling' }),
    sentence: 'Paused by you: travelling.',
    verb: 'Resume',
  },
  {
    name: 'paused because decide-without-asking was turned off',
    got: row({}, { state: 'paused', pausedReasonCode: 'yolo_not_allowed' }),
    sentence: 'Paused: decide-without-asking is off.',
    verb: 'Open settings',
  },
  {
    name: 'paused because the mission no longer validates',
    got: row({}, { state: 'paused', pausedReasonCode: 'charter_invalid' }),
    sentence: 'Paused: the mission no longer checks out.',
    verb: 'Review',
  },
  {
    name: 'day budget spent',
    got: row({ budgetSpent: { resumesAt: '09:00' } }),
    sentence: 'Habit Coach stopped for today. Continues 09:00.',
    verb: null,
  },
  {
    name: 'circuit breaker',
    got: row({ breaker: { actionClass: 'Merging', failures: 3 } }),
    sentence: 'Merging is paused after 3 failures. Everything else continues.',
    verb: 'Undo last',
  },
  {
    name: 'ended by its own end condition',
    got: row({}, { state: 'ended' }),
    sentence: 'Launch the app reached its end.',
    verb: null,
  },
  {
    name: 'stopped by the owner',
    got: row({}, { state: 'stopped', stopReasonCode: 'owner_stopped' }),
    sentence: 'You stopped Launch the app.',
    verb: null,
  },
  {
    name: 'personality missing',
    got: renderMissionStatus({ mission: mission({ state: 'paused' }), personality: null }),
    sentence: 'habit-coach is gone. Launch the app is paused.',
    verb: 'Pick a personality',
  },
  {
    name: 'kill switch',
    got: row({ missionsEnabled: false }),
    sentence: 'Missions are off.',
    verb: 'Open settings',
  },
];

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

describe('renderMissionStatus: one sentence and one verb per row of the status table', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(c.got).toEqual({ sentence: c.sentence, verb: c.verb });
    });
  }

  it('no default sentence carries an internal word', () => {
    for (const c of CASES) {
      for (const word of BANNED) {
        expect(c.got.sentence.includes(word), `${c.name}: "${c.got.sentence}" has ${word}`).toBe(
          false,
        );
      }
    }
  });

  it('a blocked reason reads as its sentence and fix with Review, after a waiting question', () => {
    const blocked = {
      sentence: 'There is nothing to work on yet.',
      fix: 'Link one under `initiatives`.',
    };
    expect(row({ blocked }, { level: 1 })).toEqual({
      sentence: 'There is nothing to work on yet. Link one under `initiatives`.',
      verb: 'Review',
    });
    expect(row({ blocked, waitingOn: 'x' }).verb).toBe('Answer');
    expect(row({ missionsEnabled: false, blocked }).sentence).toBe('Missions are off.');
    // On a paused mission the reason follows the pause sentence.
    expect(
      row({ blocked }, { state: 'paused', pausedReasonCode: 'charter_invalid' }).sentence,
    ).toBe(
      'Paused: the mission no longer checks out. There is nothing to work on yet. Link one under `initiatives`.',
    );
  });

  it('every blocked code renders with no internal word outside a backticked command or key', () => {
    for (const code of BLOCKED_CODES) {
      const s = row({ blocked: blockedCopy(code, 'm1') }, { level: 1 });
      expect(s.verb).toBe('Review');
      const plain = s.sentence.replace(/`[^`]*`/g, '');
      for (const word of BANNED)
        expect(plain.includes(word), `${code}: "${plain}" has ${word}`).toBe(false);
      for (const word of ['port', 'tick', 'posture', 'sha', 'premortem']) {
        expect(
          new RegExp(`\\b${word}\\b`, 'i').test(plain),
          `${code}: "${plain}" has ${word}`,
        ).toBe(false);
      }
    }
  });

  it('every other pause code reads in plain words with Review', () => {
    for (const code of [
      'charter_changed_outside_service',
      'charter_row_mismatch',
      'reassign_pending',
    ] as const) {
      const s = row({}, { state: 'paused', pausedReasonCode: code });
      expect(s.verb).toBe('Review');
      for (const word of BANNED) expect(s.sentence.includes(word), `${code} ${word}`).toBe(false);
    }
  });

  it('precedence: the kill switch beats a waiting question; a question beats the breaker', () => {
    expect(row({ missionsEnabled: false, waitingOn: 'x' }).sentence).toBe('Missions are off.');
    expect(row({ waitingOn: 'x', breaker: { actionClass: 'Merging', failures: 2 } }).verb).toBe(
      'Answer',
    );
  });

  it('a stopped mission is not reported as gone or off', () => {
    const s = renderMissionStatus({
      mission: mission({ state: 'stopped', stopReasonCode: 'owner_stopped' }),
      personality: null,
      missionsEnabled: false,
    });
    expect(s.sentence).toBe('You stopped Launch the app.');
  });
});
