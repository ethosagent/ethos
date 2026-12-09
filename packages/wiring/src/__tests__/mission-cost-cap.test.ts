import { BUDGET_LIMIT_PREFIX, COST_CAP_PREFIX } from '@ethosagent/goal-runner';
import { BUDGET_LIMIT_TEXT_PREFIX, COST_CAP_TEXT_PREFIX } from '@ethosagent/mission-runner';
import { describe, expect, it } from 'vitest';

// Mission-runner never imports goal-runner, so it recognizes a cost-cap stop by the text goal-runner
// writes (`budget-stop.ts`). This pins that the two spell it the same.
describe('the cost-cap text is spelled the same on both sides', () => {
  it('mission-runner matches what goal-runner writes', () => {
    expect(COST_CAP_TEXT_PREFIX).toBe(COST_CAP_PREFIX);
  });

  // The `interrupted` stop the runner writes at the cap (`workspace-port.ts` `budgetText`): `settleBudgetStops` reads it.
  it('mission-runner matches the text of an interrupted budget stop', () => {
    expect(BUDGET_LIMIT_TEXT_PREFIX).toBe(BUDGET_LIMIT_PREFIX);
  });
});
