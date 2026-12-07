// Task 2.6a: the waiting sentence and the level-4 clock sentence carry no internal words.

import { describe, expect, it } from 'vitest';
import { renderClockSentence, renderMissionStatus } from '../tell/status';

const BANNED = /YOLO|\bL[0-4]\b|\bThink\b|\bAct\b|\bTell\b|grant|ledger|charter/i;

describe('question sentences', () => {
  it('the waiting sentence names the parked item and says the rest continues', () => {
    const s = renderMissionStatus({
      mission: {
        title: 'Habit Coach',
        state: 'active',
        level: 1,
        pausedReason: null,
        pausedReasonCode: null,
        stopReason: null,
        stopReasonCode: null,
        personalityId: 'engineer',
      },
      personality: { name: 'Ada' },
      waitingOn: 'Add a streak counter',
    });
    expect(s.sentence).toBe(
      'Ada is waiting on you: Add a streak counter. This stays parked until you answer. The rest continues.',
    );
    expect(s.sentence).not.toMatch(BANNED);
  });

  it('the clock sentence says when the next version starts and that the owner can stop it', () => {
    const s = renderClockSentence(new Date('2026-12-08T09:30:00Z'), 'UTC');
    expect(s).toBe('I will start the next version Tue 9:30 AM unless you stop me.');
    expect(s).not.toMatch(BANNED);
  });

  it('the clock sentence reads in the given zone', () => {
    const s = renderClockSentence(new Date('2026-12-08T09:30:00Z'), 'Asia/Kolkata');
    expect(s).toContain('3:00 PM');
  });
});
