// `liveOfRuntime` (`MissionsRuntime.liveOf`, plan B1): the composition root reads the mission ledger's
// view and the goal store and hands them to `missionLiveOf`. Fakes for the view, charters and goal reads.

import type { BacklogItem, Constitution, GoalEvent, MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { MissionGoalAudit } from '../compose-missions-export';
import { liveOfRuntime } from '../compose-missions-live';

const ITEM: BacklogItem = {
  id: 'plan-a',
  missionId: 'm1',
  versionId: 'v1',
  milestoneId: null,
  sourceKind: 'plan',
  sourceRef: null,
  title: 'Auth API',
  bodyMd: '',
  kind: 'code',
  rank: 1,
  state: 'in_goal',
  decisionEventId: null,
  goalId: 'g1',
  createdAt: 'x',
  updatedAt: 'x',
};

const spent = (usd: number, id: string): MissionEvent => ({
  id,
  missionId: 'm1',
  traceId: 't',
  parentId: null,
  kind: 'fyi',
  actor: 'system',
  refStore: null,
  refId: null,
  payloadJson: JSON.stringify({ code: 'budget_spent', spentUsd: usd }),
  redacted: false,
  at: `2026-12-09T00:00:0${id.slice(1)}.000Z`,
});

const goalEvent = (
  eventType: GoalEvent['eventType'],
  attemptN: number,
  seq: number,
): GoalEvent => ({
  id: seq,
  goalId: 'g1',
  seq,
  eventType,
  payload: { attemptN },
  createdAt: seq,
});

function rig(over: { inert?: boolean; audit?: MissionGoalAudit; events?: MissionEvent[] } = {}) {
  const view = {
    getMission: (id: string) => (id === 'm1' ? { id: 'm1', state: 'active' } : null),
    listBacklog: () => [ITEM],
    listEvents: () => over.events ?? [],
  };
  const goalStore = {
    get: () => ({ status: 'running' as const }),
    getEvents: () => [
      goalEvent('attempt_start', 1, 1),
      goalEvent('tool_start', 1, 2),
      goalEvent('attempt_start', 2, 3),
      goalEvent('turn_text', 2, 4),
    ],
  };
  return liveOfRuntime(
    (fn) => fn(),
    async () => over.inert === true,
    () => ({
      view: view as never,
      charters: {
        load: async () => ({ grant: { spend: { usd_per_day: 10, usd_total: 4 } } }) as never,
      },
    }),
    async () => ({}) as Constitution,
    {
      goalStore: goalStore as never,
      ...(over.audit === undefined ? {} : { goalAudit: async () => over.audit }),
    },
  );
}

describe('liveOfRuntime', () => {
  it('null while missions are off, and for a mission that does not exist', async () => {
    expect(await rig({ inert: true })('m1')).toBeNull();
    expect(await rig()('nope')).toBeNull();
  });

  it('without latestEventOf scans the goal events for the newest structural one', async () => {
    const live = await rig()('m1');
    expect(live?.items[0]).toMatchObject({ n: 1, phase: 'running', attempt: 2, goalId: 'g1' });
    expect(live?.now.sentence).toBe("Item 1 'Auth API': running, attempt 2");
  });

  it('reads the goal audit when the host has one, through latestEventOf', async () => {
    const audit: MissionGoalAudit = {
      get: () => ({ status: 'running' }),
      getAttempts: () => [],
      listEvidence: () => [],
      latestEventOf: () => goalEvent('verify_start', 3, 9),
    };
    const live = await rig({ audit })('m1');
    expect(live?.items[0]).toMatchObject({ phase: 'verifying', attempt: 3 });
  });

  it('folds spend against the charter caps (usd_total wins over the day cap)', async () => {
    const live = await rig({ events: [spent(1, 'e1'), spent(1, 'e2'), spent(2, 'e3')] })('m1');
    expect(live?.feed.map((r) => r.sentence)).toEqual([
      'Spend reached 50% of the total cap: $2.00 of $4.00.',
      'Spend reached 100% of the total cap: $4.00 of $4.00.',
    ]);
  });
});
