// `missionExportExtras`: the caps and the goal-attempt audit that `ethos missions export` (v2) adds
// to the ledger rows the read view already holds. Fakes for the goal reader and the charter service.

import type { Constitution, EvidenceRow, Goal, GoalAttempt } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type MissionGoalAudit, missionExportExtras } from '../compose-missions-export';

const item = (id: string, goalId: string | null) => ({ id, goalId });
const view = (items: Array<{ id: string; goalId: string | null }>) => ({
  listBacklog: () => items as never,
});
const charters = (spend?: Record<string, number>) => ({
  load: async () => ({ grant: { spend } }) as never,
});
const constitution = (maxUsdPerDay?: number) => async (): Promise<Constitution> =>
  ({ missions: maxUsdPerDay === undefined ? {} : { maxUsdPerDay } }) as Constitution;

const attempt = (n: number, status: 'pass' | 'fail', over: Partial<GoalAttempt> = {}) =>
  ({
    id: `a${n}`,
    goalId: 'g1',
    n,
    startedAt: Date.parse('2026-12-01T10:00:00.000Z') + n * 1000,
    completedAt: Date.parse('2026-12-01T10:00:30.000Z') + n * 1000,
    costUsd: 0.25,
    verdict: {
      score: status === 'pass' ? 1 : 0.5,
      perCriterion: [
        {
          id: 'cookie-flags',
          status,
          method: 'sandbox',
          evidence: 'x',
          judges: [
            {
              alias: 'j1',
              family: 'openai',
              met: status === 'pass',
              score: 0.9,
              rationale: 'r',
              evidenceIds: [],
            },
          ],
        },
        { id: 'rate-limit', pass: status === 'pass', evidence: 'y' },
      ],
    },
    ...over,
  }) as unknown as GoalAttempt;

const evidence = (id: string, kind: EvidenceRow['kind'], attemptN: number | null): EvidenceRow => ({
  id,
  goalId: 'g1',
  attemptN,
  criterionId: null,
  kind,
  producer: 'runner',
  contentSha256: `sha-${id}`,
  bytes: 10,
  mime: 'image/png',
  redacted: false,
  truncated: false,
  createdAt: Date.parse('2026-12-01T10:01:00.000Z'),
  purgedAt: null,
});

function reader(): MissionGoalAudit {
  return {
    get: (id) => (id === 'g1' ? ({ status: 'completed' } as Goal) : null),
    getAttempts: (id) => (id === 'g1' ? [attempt(1, 'fail'), attempt(2, 'pass')] : []),
    listEvidence: (id) =>
      id === 'g1' ? [evidence('e1', 'screenshot', 2), evidence('e2', 'check_stdout', 1)] : [],
  };
}

describe('missionExportExtras', () => {
  it('reads the mission caps and the constitution ceiling', async () => {
    const out = await missionExportExtras('m1', {
      view: view([]),
      charters: charters({ usd_per_day: 5, usd_total: 40, one_off_max_usd: 2 }),
      constitution: constitution(50),
      goals: async () => undefined,
    });
    expect(out.caps).toEqual({ dayUsd: 5, totalUsd: 40, oneOffMaxUsd: 2, globalDayUsd: 50 });
  });

  it('omits caps the charter and the constitution do not set', async () => {
    const out = await missionExportExtras('m1', {
      view: view([]),
      charters: charters(undefined),
      constitution: constitution(undefined),
      goals: async () => undefined,
    });
    expect(out.caps).toEqual({ dayUsd: 0 });
  });

  it('is an empty goal list when no backlog item has a goal', async () => {
    const out = await missionExportExtras('m1', {
      view: view([item('b1', null)]),
      charters: charters(),
      constitution: constitution(),
      goals: async () => undefined,
    });
    expect(out.goals).toEqual([]);
  });

  it('is null (unreadable) when items have goals and there is no goal reader', async () => {
    const out = await missionExportExtras('m1', {
      view: view([item('b1', 'g1')]),
      charters: charters(),
      constitution: constitution(),
      goals: async () => undefined,
    });
    expect(out.goals).toBeNull();
  });

  it('lists attempts with check results, judge votes and evidence rows per goal', async () => {
    const out = await missionExportExtras('m1', {
      view: view([item('b1', 'g1'), item('b2', null)]),
      charters: charters(),
      constitution: constitution(),
      goals: async () => reader(),
    });
    expect(out.goals).toHaveLength(1);
    const goal = out.goals?.[0];
    expect(goal).toMatchObject({ goalId: 'g1', itemId: 'b1', status: 'completed' });
    expect(goal?.attempts.map((a) => [a.id, a.n, a.score])).toEqual([
      ['a1', 1, 0.5],
      ['a2', 2, 1],
    ]);
    expect(goal?.attempts[0]?.startedAt).toBe('2026-12-01T10:00:01.000Z');
    expect(goal?.attempts[0]?.checks).toEqual([
      {
        id: 'cookie-flags',
        status: 'fail',
        method: 'sandbox',
        judges: [{ alias: 'j1', family: 'openai', met: false, score: 0.9 }],
      },
      { id: 'rate-limit', status: 'fail', method: null, judges: [] },
    ]);
    expect(goal?.attempts[1]?.checks.map((c) => c.status)).toEqual(['pass', 'pass']);
    expect(goal?.evidence).toEqual([
      expect.objectContaining({
        id: 'e1',
        kind: 'screenshot',
        attemptN: 2,
        contentSha256: 'sha-e1',
        createdAt: '2026-12-01T10:01:00.000Z',
        purged: false,
      }),
      expect.objectContaining({ id: 'e2', kind: 'check_stdout', attemptN: 1 }),
    ]);
  });

  it('keeps the rest when one goal is missing from the goal store', async () => {
    const out = await missionExportExtras('m1', {
      view: view([item('b1', 'gone'), item('b2', 'g1')]),
      charters: charters(),
      constitution: constitution(),
      goals: async () => reader(),
    });
    expect(out.goals?.map((g) => [g.goalId, g.status])).toEqual([
      ['gone', 'unknown'],
      ['g1', 'completed'],
    ]);
    expect(out.goals?.[0]?.attempts).toEqual([]);
  });
});
