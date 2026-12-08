import { COST_CAP_PREFIX } from '@ethosagent/goal-runner';
import { COST_CAP_TEXT_PREFIX } from '@ethosagent/mission-runner';
import { describe, expect, it } from 'vitest';

// Mission-runner never imports goal-runner, so it recognizes a cost-cap stop by the text goal-runner
// writes (`budget-stop.ts`). This pins that the two spell it the same.
describe('the cost-cap text is spelled the same on both sides', () => {
  it('mission-runner matches what goal-runner writes', () => {
    expect(COST_CAP_TEXT_PREFIX).toBe(COST_CAP_PREFIX);
  });
});
