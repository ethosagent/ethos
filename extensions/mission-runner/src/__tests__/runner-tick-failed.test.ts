// A step that throws every tick (here `approveParked`) used to leave only a warn log. Two failing ticks
// in a row now open the `tick_failed` blocked reason; the next clean tick clears it.
// Enforcer: `BlockedTracker.observe` (tell/blocked.ts) fed `facts.failed` by `MissionRunner.#tickMission`.

import { describe, expect, it } from 'vitest';
import { MissionRunner } from '../runner';
import { openBlockedAll } from '../tell/blocked';
import { charterDoc, OPEN_CONSTITUTION, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

describe('MissionRunner.tick, a failing step', () => {
  it('opens tick_failed on the second failing tick, clears it on a clean one', async () => {
    const s = runnerSetup();
    await s.activate(
      yamlOf(charterDoc({ id: 'm1', level: 1, grant: {}, workspace: { provider: 'e2b' } })),
      'm1',
    );
    let failing = true;
    const runner = new MissionRunner({
      store: s.store,
      machine: s.machine,
      audit: s.audit,
      charters: s.service,
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
      posture: async () => ({ ok: true }),
      act: { run: async () => ({ adopted: [], rejected: [], waiting: [], goals: [] }) },
      goalApprover: {
        approveParked: async () => {
          if (failing) {
            throw new TypeError("Cannot read properties of undefined (reading 'prepare')");
          }
          return { awaiting: false, noChecks: false, others: false };
        },
      },
    });
    const open = () => openBlockedAll(s.store.listEvents('m1')).map((r) => r.code);
    await runner.tick();
    expect(open()).not.toContain('tick_failed');
    await runner.tick();
    const reason = openBlockedAll(s.store.listEvents('m1')).find((r) => r.code === 'tick_failed');
    expect(reason?.sentence).toBe(
      "The mission keeps hitting an error: Cannot read properties of undefined (reading 'prepare')",
    );
    expect(reason?.fix).toContain('ethos errors --recent 5');
    failing = false;
    await runner.tick();
    expect(open()).not.toContain('tick_failed');
  });
});
