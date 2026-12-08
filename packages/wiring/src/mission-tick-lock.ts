// The tick's write lock, given back during slow Think and Land work (review 3, H1).
//
// `createMissionTick` holds `missions.write.lock` while the runner decides. A Think turn (premortem,
// plan; up to 120 s) or a landing (`git push` and `git merge`; up to 120 s) must not run under it:
// an owner pause, stop or save waits only `writeLockWaitMs` (15 s) and would answer `missions_busy`
// for minutes. The slow call therefore runs through `outsideTickLock`: the lock is released, the call
// runs, and the lock is taken again before the caller does its next store write. Report turns do the
// same by another route (`MissionRunner.flushReports` with a `ReportLock`).
//
// The binding rides on `AsyncLocalStorage`, so only work started inside `MissionTickLock.run` yields.
// An owner path that holds the lock itself (`withWriteLock`) or a test that calls the runner directly
// has no binding, and `outsideTickLock` just runs the call, as before.
//
// Callers MUST re-check what they read before the call once it returns (the mission's state, the
// version's spec sha): the owner may have changed either meanwhile. Enforcers: the planner
// (`MissionPlanner.ensure`, outcome `discarded`), `ensurePremortem` (`stillCurrent`) and
// `MissionRunner` (`#gone`). Pinned by `__tests__/mission-tick-lock.test.ts`.
//
// LIMITATION: when the lock cannot be taken again within `waitMs`, the tick is `lost`: it throws
// `missions_busy`, the runner stops the tick, and nothing else is written until the next tick. A
// budget hold of a Think turn that ended this way is not settled; it expires on its own TTL.

import { AsyncLocalStorage } from 'node:async_hooks';
import { tryAcquireMissionWriteLock } from './mission-write-lock';

interface Binding {
  dataDir: string;
  waitMs: number;
  /** Releases the lock the tick holds now; null while the lock is given back. */
  release: (() => void) | null;
  /** Calls to `outsideTickLock` that have not yet taken the lock again. */
  outside: number;
  lost: boolean;
}

const bound = new AsyncLocalStorage<Binding>();

/** What the runner reads (`MissionRunnerDeps.tickLock`); false outside a bound tick. */
export const tickLockState = {
  /** True while a slow call runs with the lock given back: the per-mission timeout waits for it. */
  yielding: (): boolean => (bound.getStore()?.outside ?? 0) > 0,
  /** True once the lock could not be taken again: the tick must write nothing more. */
  lost: (): boolean => bound.getStore()?.lost === true,
};

export interface MissionTickLock {
  /** Runs `fn` with the binding active, so `outsideTickLock` inside it gives the lock back. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Releases the lock if the tick holds it (a no-op after a failed re-take). */
  release(): void;
  lost(): boolean;
}

/** `release` is the release of the lock the tick has just acquired. */
export function createMissionTickLock(opts: {
  dataDir: string;
  waitMs?: number;
  release: () => void;
}): MissionTickLock {
  const binding: Binding = {
    dataDir: opts.dataDir,
    waitMs: opts.waitMs ?? 15_000,
    release: opts.release,
    outside: 0,
    lost: false,
  };
  return {
    run: (fn) => bound.run(binding, fn),
    release: () => {
      const release = binding.release;
      binding.release = null;
      release?.();
    },
    lost: () => binding.lost,
  };
}

/** `fn` as a call that runs with the tick's lock given back: for a call that writes no mission row. */
export function outsideTick<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) => outsideTickLock(() => fn(...args));
}

/**
 * Runs `fn` with the tick's lock released, then takes it again. `fn` must write nothing to the
 * mission store. Throws `missions_lock_lost` when an earlier call already lost the lock, and
 * `missions_busy` when this one cannot take it again; `fn`'s own error is rethrown after the re-take.
 */
export async function outsideTickLock<T>(fn: () => Promise<T>): Promise<T> {
  const b = bound.getStore();
  if (b === undefined || b.release === null) {
    if (b?.lost === true) throw new Error('missions_lock_lost');
    return fn();
  }
  const release = b.release;
  b.release = null;
  b.outside++;
  release();
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await fn() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  try {
    const again = await tryAcquireMissionWriteLock(b.dataDir, b.waitMs);
    if (!again.ok) {
      b.lost = true;
      throw new Error(`missions_busy: ${again.message}`);
    }
    b.release = again.release;
  } catch (err) {
    b.lost = true;
    throw err;
  } finally {
    b.outside--;
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
