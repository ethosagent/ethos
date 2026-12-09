// A dependent item starts in the tick its predecessor lands: the bridge's start step waits on an unmerged earlier
// commit (`startWaitOf`), the lander then merges it in the same tick, so the runner starts again once and shows no
// stale `waiting_earlier_item`. Enforcer: `MissionRunner.#tickMission` (re-run after `landedNow`), `MissionLander`.

import { describe, expect, it } from 'vitest';
import type { ActBridgeResult } from '../act/bridge';
import { MissionRunner } from '../runner';
import { charterDoc, OPEN_CONSTITUTION, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const WAIT: ActBridgeResult = {
  adopted: [],
  rejected: [],
  waiting: [],
  goals: [],
  startBlocked: {
    code: 'waiting_earlier_item',
    itemId: 'i2',
    title: 'Build rate-limited login',
    earlierTitle: 'Build sign-up flow',
    earlierId: 'i1',
    earlierWhy: 'landing',
  },
};
const STARTED: ActBridgeResult = {
  adopted: [],
  rejected: [],
  waiting: [],
  goals: [{ itemId: 'i2', goalId: 'g2' }],
};

async function ticked(landedNow: boolean) {
  const s = runnerSetup();
  await s.activate(
    yamlOf(charterDoc({ id: 'm1', level: 2, grant: {}, workspace: { provider: 'e2b' } })),
    'm1',
  );
  let landed = false;
  let runs = 0;
  const runner = new MissionRunner({
    store: s.store,
    machine: s.machine,
    audit: s.audit,
    charters: s.service,
    constitution: async () => OPEN_CONSTITUTION,
    goals: { create: async () => ({ id: 'g' }) },
    estimateUsd: () => 1,
    onError: () => undefined,
    posture: async () => ({ ok: true }),
    act: {
      run: async () => {
        runs++;
        return landed ? STARTED : WAIT;
      },
    },
    lander: {
      landVerified: async () => {
        landed = landedNow;
        return landedNow ? { ciNotGreen: false, landedNow: true } : { ciNotGreen: false };
      },
    },
  });
  await runner.tick();
  const waits = s.store
    .listEvents('m1')
    .filter((e) => JSON.stringify(e.payloadJson ?? e).includes('waiting_earlier_item'));
  return { runs: () => runs, waits };
}

describe('the tick that lands an item starts its dependent', () => {
  it('a merge in the tick re-runs the start step once and writes no stale wait', async () => {
    const r = await ticked(true);
    expect(r.runs()).toBe(2);
    expect(r.waits).toEqual([]);
  });

  it('no merge in the tick leaves the bridge run once', async () => {
    const r = await ticked(false);
    expect(r.runs()).toBe(1);
    expect(r.waits).toHaveLength(1);
  });
});
