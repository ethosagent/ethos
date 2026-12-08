// The tick's write lock, given back during a slow Think turn (review 3, H1; narrowed in review 4).
//
// `createMissionTick` holds `missions.write.lock` while the runner decides. A Think turn (premortem,
// plan; up to 120 s) must not run under it: an owner pause, stop or save waits only `writeLockWaitMs`
// (15 s) and would answer `missions_busy` for minutes. The model call therefore runs through
// `outsideTickLock`: the lock is released, the call runs, and the lock is taken again before the
// caller does its next store write. Report turns do the same by another route
// (`MissionRunner.flushReports` with a `ReportLock`).
//
// Git is NOT given back: landing, bundle transfer and every other git call run under the lock, each
// bounded by its own git timeout (`mission-act-binding.ts` builds `gitExec` with no wrapper). A pause
// or save that arrives during a landing waits for it, at most that timeout (limitation, G-MSN-LAND).
//
// The binding rides on `AsyncLocalStorage`, so only work started inside `MissionTickLock.run` yields.
// An owner path that holds the lock itself (`withWriteLock`) or a test that calls the runner directly
// has no binding, and `outsideTickLock` just runs the call, as before.
//
// Overlapping calls are reference-counted: the lock is released when the first call goes outside and
// taken again once the last one returns; every caller returns only after that re-take, so none ever
// returns "holding" while nobody holds. `MissionTickLock.release()` closes the binding: a call the
// runner abandoned (`#bounded`) keeps the binding in its async context, and after the close
// `outsideTickLock` throws `missions_lock_lost` BEFORE it runs `fn` (a closed or lost binding never
// pays for a model call and never takes the lock); a re-take that lands after the close is released
// at once.
//
// An abandoned run: `MissionRunner.#bounded` brackets each mission's work with `tickLockState.scope()`
// and its abort signal. Once that signal aborts the run is abandoned while the tick goes on with the
// next mission: `tickLockState.lost()` is true for it and `outsideTickLock` throws `missions_lock_lost`
// before `fn`, so it can neither give back the lock the live tick holds nor start a model call.
// `yielding()` of a scope is that run's own, so one mission's yield never re-arms another's timeout.
// LIMITATION: a call already outside when its run is abandoned keeps running, and re-takes the lock
// if it is the last one back. Enforcers: `__tests__/mission-tick-lock.test.ts`.
//
// Callers MUST re-check what they read before the call once it returns (the mission's state, the
// version's spec sha, the newest premortem, the charter sha): the owner or another process's tick
// may have changed any of them meanwhile. Enforcers: the planner (`MissionPlanner.ensure`, outcome
// `discarded`), `ensurePremortem` (`stillCurrent`) and `MissionRunner` (`#gone`). A lost or closed
// binding makes `tickLockState.lost()` true, and each of those writes nothing then. Pinned by
// `think-stale.test.ts` and `tick-lock-yield.test.ts`.
//
// LIMITATIONS: when the lock cannot be taken again within `waitMs`, the tick is `lost`: it throws
// `missions_busy`, the runner stops the tick, and nothing else is written until the next tick. A
// budget hold of a Think turn that ended this way is not settled; it expires on its own TTL.
// L-2: a store write already in flight when the lock is lost still lands. L-3: the lock is taken
// again by a plain acquire, so another process may have run a whole tick in between (the re-checks
// above and the merge CAS are what make that safe).

import { AsyncLocalStorage } from 'node:async_hooks';
import { tryAcquireMissionWriteLock } from './mission-write-lock';

interface Binding {
  dataDir: string;
  waitMs: number;
  /** Releases the lock the tick holds now; null while the lock is given back. */
  release: (() => void) | null;
  /** Calls to `outsideTickLock` that are running with the lock given back. */
  outside: number;
  /** Settles when the last outside call has taken the lock again (or failed to). */
  window: Promise<void> | null;
  settleWindow: () => void;
  failWindow: (err: unknown) => void;
  lost: boolean;
  /** The tick ended: nothing may take the lock for it again. */
  closed: boolean;
}

const bound = new AsyncLocalStorage<Binding>();

/** One mission's run inside the tick (`RunScope.enter`): its own signal and its own outside count. */
interface Run {
  signal: AbortSignal | null;
  outside: number;
}

const runs = new AsyncLocalStorage<Run>();

/** What `MissionRunner` brackets one mission's tick work with (`#bounded`). */
export interface RunScope {
  /** Runs `fn` as that run: once `signal` aborts the run is abandoned and can no longer go outside. */
  enter<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T>;
  /** True while a call of THIS run is outside the lock: only its own timeout waits. */
  yielding(): boolean;
}

/** What the runner reads (`MissionRunnerDeps.tickLock`); false outside a bound tick. */
export const tickLockState = {
  /** True while a slow call runs with the lock given back (this run's, inside a scope): the per-mission timeout waits for it. */
  yielding: (): boolean => ((runs.getStore() ?? bound.getStore())?.outside ?? 0) > 0,
  /**
   * True once this caller must write nothing more: the lock was lost, the tick ended, or (inside a
   * scope) the runner abandoned this run. Pinned by `mission-tick-lock.test.ts`.
   */
  lost: (): boolean => {
    const b = bound.getStore();
    return b?.lost === true || b?.closed === true || runs.getStore()?.signal?.aborted === true;
  },
  scope: (): RunScope => {
    const run: Run = { signal: null, outside: 0 };
    return {
      enter: (signal, fn) => {
        run.signal = signal;
        return runs.run(run, fn);
      },
      yielding: () => run.outside > 0,
    };
  },
};

export interface MissionTickLock {
  /** Runs `fn` with the binding active, so `outsideTickLock` inside it gives the lock back. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Releases the lock if the tick holds it, and closes the binding (a no-op after a failed re-take). */
  release(): void;
  /** True when a re-take failed. */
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
    window: null,
    settleWindow: () => {},
    failWindow: () => {},
    lost: false,
    closed: false,
  };
  return {
    run: (fn) => bound.run(binding, fn),
    release: () => {
      binding.closed = true;
      const release = binding.release;
      binding.release = null;
      release?.();
    },
    lost: () => binding.lost,
  };
}

/**
 * Runs `fn` with the tick's lock released, then takes it again. `fn` must write nothing to the
 * mission store. Throws `missions_lock_lost` when the lock was lost or the tick has ended, and
 * `missions_busy` when this call cannot take it again; `fn`'s own error is rethrown after the re-take,
 * or kept as the `cause` when the re-take fails too.
 */
export async function outsideTickLock<T>(fn: () => Promise<T>): Promise<T> {
  const b = bound.getStore();
  if (b === undefined) return fn();
  // A re-take is in flight (the last outside call just returned): wait for it, then start afresh.
  while (b.window !== null && b.outside === 0) {
    try {
      await b.window;
    } catch {
      // The failure is on `b.lost`; checked below.
    }
  }
  const run = runs.getStore();
  // A lost or closed binding, or a run the runner abandoned, never runs `fn` (no model call is paid
  // for) and never touches the lock the live tick holds.
  if (b.lost || b.closed || run?.signal?.aborted === true) throw new Error('missions_lock_lost');
  if (b.outside === 0) {
    // First call out: give the lock back and open the window the last call to return will settle.
    b.window = new Promise<void>((resolve, reject) => {
      b.settleWindow = resolve;
      b.failWindow = reject;
    });
    b.window.catch(() => {});
    const release = b.release;
    b.release = null;
    release?.();
  }
  const window = b.window as Promise<void>;
  b.outside++;
  if (run !== undefined) run.outside++;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await fn() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  if (run !== undefined) run.outside--;
  b.outside--;
  if (b.outside === 0) {
    // Last call back: take the lock again for everyone waiting on this window.
    try {
      if (b.closed) throw new Error('missions_lock_lost');
      const again = await tryAcquireMissionWriteLock(b.dataDir, b.waitMs);
      if (!again.ok) {
        b.lost = true;
        throw new Error(`missions_busy: ${again.message}`);
      }
      if (b.closed) {
        again.release();
        throw new Error('missions_lock_lost');
      }
      b.release = again.release;
      b.window = null;
      b.settleWindow();
    } catch (err) {
      b.lost = true;
      b.window = null;
      b.failWindow(err);
    }
  }
  try {
    await window;
  } catch (err) {
    // The window's error is shared by every waiter: each gets its own, carrying its own fn error.
    if (!(err instanceof Error)) throw err;
    throw new Error(err.message, outcome.ok ? undefined : { cause: outcome.error });
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
