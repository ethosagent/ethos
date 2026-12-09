// Review 3, H1 (narrowed in review 4: Think turns only): while a Think turn runs with the caller's write lock given back
// (`MissionRunnerDeps.tickLock`), the runner must (1) stop acting on a mission the owner paused in
// that time, (2) not time the mission out for the length of such a call, and (3) stop the whole tick
// once the lock is lost. Enforcers: `MissionRunner.#gone`, `#bounded`, the loop's `lost` check.

import { describe, expect, it } from 'vitest';
import type { MissionPlanner } from '../think/version-plan';
import { world } from './question-fixtures';
import { V0 } from './version-fixtures';

function rig(
  o: {
    afterPlan?: () => void;
    planMs?: number;
    tickLock?: { yielding(): boolean; lost(): boolean };
    tickTimeoutMs?: number;
  } = {},
) {
  const ran: string[] = [];
  const planner: Pick<MissionPlanner, 'ensure'> = {
    ensure: async () => {
      if (o.planMs !== undefined) await new Promise((r) => setTimeout(r, o.planMs));
      o.afterPlan?.();
      return 'planned';
    },
  };
  const w = world('yolo', {
    versions: [V0],
    runnerDeps: {
      planner,
      act: {
        run: async (m) => {
          ran.push(m.id);
          return { goals: [] } as never;
        },
      },
      ...(o.tickLock ? { tickLock: o.tickLock } : {}),
      ...(o.tickTimeoutMs !== undefined ? { tickTimeoutMs: o.tickTimeoutMs } : {}),
    },
  });
  return { w, ran };
}

describe('MissionRunner with a caller that gives its lock back', () => {
  it('runs the bridge when nothing changed', async () => {
    const { w, ran } = rig();
    await w.runner.tick();
    expect(ran).toEqual(['m1']);
  });

  it('does not run the bridge for a mission paused while the planner turn was in flight', async () => {
    const holder: { pause: () => void } = { pause: () => {} };
    const { w, ran } = rig({ afterPlan: () => holder.pause() });
    // The owner pauses during the turn (the lock was theirs to take).
    holder.pause = () => w.h.store.updateMission('m1', { state: 'paused' });
    await w.runner.tick();
    expect(ran).toEqual([]);
  });

  it('does not run the bridge when the charter was saved while the planner turn was in flight (review 4, M-B)', async () => {
    const holder: { save: () => void } = { save: () => {} };
    const { w, ran } = rig({ afterPlan: () => holder.save() });
    holder.save = () => w.h.store.updateMission('m1', { charterSha256: 'b'.repeat(64) });
    await w.runner.tick();
    expect(ran).toEqual([]);
  });

  it('writes nothing more once the lock is lost after the bridge ran (review 4, M-A)', async () => {
    const lock = { lost: false };
    const w = world('yolo', {
      versions: [V0],
      runnerDeps: {
        tickLock: { yielding: () => false, lost: () => lock.lost },
        act: {
          run: async () => {
            lock.lost = true;
            return { goals: [] } as never;
          },
        },
      },
    });
    expect((await w.runner.tick()).missions).toEqual([]);
  });

  it('a call that runs without the lock is not timed out, while any other hang still is', async () => {
    let yielding = true;
    const slow = rig({
      planMs: 120,
      tickTimeoutMs: 30,
      tickLock: { yielding: () => yielding, lost: () => false },
    });
    expect((await slow.w.runner.tick()).missions).toEqual([{ id: 'm1', outcome: 'acted' }]);
    yielding = false;
    const hung = rig({
      planMs: 120,
      tickTimeoutMs: 30,
      tickLock: { yielding: () => yielding, lost: () => false },
    });
    expect((await hung.w.runner.tick()).missions).toEqual([{ id: 'm1', outcome: 'error' }]);
  });

  it('a lost lock stops the tick before any mission acts', async () => {
    const { w, ran } = rig({ tickLock: { yielding: () => false, lost: () => true } });
    expect((await w.runner.tick()).missions).toEqual([]);
    expect(ran).toEqual([]);
  });
});
