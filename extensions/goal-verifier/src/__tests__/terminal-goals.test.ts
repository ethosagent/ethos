import { KNOWN_GOAL_STATUSES } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { terminalGoals } from '../terminal-goals';

// The one definition of "a finished goal" evidence may be pruned for (CLI `ethos goals evidence prune`
// and the web `goals.evidence.prune` both call it).

describe('terminalGoals', () => {
  it('keeps completed, exhausted, failed and cancelled and nothing else', () => {
    const all = KNOWN_GOAL_STATUSES.map((status) => ({ id: status, status }));
    expect(
      terminalGoals(all)
        .map((g) => g.status)
        .sort(),
    ).toEqual(['cancelled', 'completed', 'exhausted', 'failed']);
  });
});
