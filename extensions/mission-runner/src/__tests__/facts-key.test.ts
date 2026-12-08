// Review 3, L5: `missionFactsKey` decides whether `on_change` skips a report as a repeat. It must
// tell two windows apart that read the same but hold different events, so a genuine repeat ("merged
// the same title again") is not suppressed. Enforcers: `collectMissionFacts` (records the window's
// event count and last event id) and `missionFactsKey` (hashes them).

import type { MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { collectMissionFacts, missionFactsKey } from '../tell/facts';

const event = (id: string, at: string): MissionEvent =>
  ({
    id,
    missionId: 'm1',
    kind: 'action',
    at,
    refId: null,
    payloadJson: JSON.stringify({ title: 'Merged the login fix' }),
  }) as unknown as MissionEvent;

function factsFor(events: MissionEvent[], since: string, until: string) {
  const store = {
    getMission: () => ({ id: 'm1', title: 'Habit', state: 'active' }),
    listEvents: () => events,
    listActions: () => [],
    listBacklog: () => [],
  };
  const f = collectMissionFacts(store as never, 'm1', since, until);
  if (f === null) throw new Error('no facts');
  return f;
}

describe('missionFactsKey', () => {
  const day1 = factsFor(
    [event('e1', '2026-12-01T10:00:00.000Z')],
    '2026-12-01T00:00:00.000Z',
    '2026-12-02T00:00:00.000Z',
  );
  const day2 = factsFor(
    [event('e9', '2026-12-02T10:00:00.000Z')],
    '2026-12-02T00:00:00.000Z',
    '2026-12-03T00:00:00.000Z',
  );

  it('two windows that read the same but hold different events have different keys', () => {
    expect(day1.shipped).toEqual(day2.shipped);
    expect(missionFactsKey(day1)).not.toBe(missionFactsKey(day2));
  });

  it('the same events in a later period still compare equal (the period is not part of the key)', () => {
    expect(missionFactsKey({ ...day1, since: 'x', until: 'y' })).toBe(missionFactsKey(day1));
  });

  it('a window with one more event of the same text has a different key', () => {
    const two = factsFor(
      [event('e1', '2026-12-01T10:00:00.000Z'), event('e2', '2026-12-01T11:00:00.000Z')],
      '2026-12-01T00:00:00.000Z',
      '2026-12-02T00:00:00.000Z',
    );
    expect(missionFactsKey(two)).not.toBe(missionFactsKey(day1));
  });
});
