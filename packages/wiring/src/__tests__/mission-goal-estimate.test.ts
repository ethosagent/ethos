import { goalEstimateUsd } from '@ethosagent/mission-runner';
import type { MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';

// The per-goal estimate (a goal's `maxCostUsd` and budget hold) reads the mission's charter:
// `grant.spend.usd_per_goal`, else $3 clamped to `usd_per_day`. Enforcer: `goalEstimateUsd`
// (mission-runner), bound as `estimateUsd` in `composeMissions` (`compose-missions.ts`).
const charter = (spend?: MissionCharter['grant']['spend']): MissionCharter =>
  ({ grant: spend === undefined ? {} : { spend } }) as MissionCharter;

describe('goalEstimateUsd', () => {
  it('defaults to $3', () => {
    expect(goalEstimateUsd(null, charter({ usd_per_day: 10 }))).toBe(3);
  });
  it('is clamped to usd_per_day', () => {
    expect(goalEstimateUsd(null, charter({ usd_per_day: 2 }))).toBe(2);
  });
  it('uses the charter value', () => {
    expect(goalEstimateUsd(null, charter({ usd_per_day: 10, usd_per_goal: 6 }))).toBe(6);
  });
  it('keeps $3 with no charter or no spend grant, so the budget check still refuses', () => {
    expect(goalEstimateUsd(null)).toBe(3);
    expect(goalEstimateUsd(null, charter())).toBe(3);
  });
});
