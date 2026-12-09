// Review 3, H1 (narrowed in review 4): the tick gives its write lock back while a Think turn's model
// call runs, so an owner pause or save does not wait for it (`missions_busy`) and the tick takes the
// lock again before its next write. Git calls (landing, bundle) stay under the lock. Enforcers:
// `outsideTickLock` / `createMissionTickLock` (mission-tick-lock.ts), `createMissionTick` (binds it),
// `createMissionThinkTurn` (the model call runs outside it, the hold and the settle inside).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MissionRunner, TickResult } from '@ethosagent/mission-runner';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMissionTick } from '../compose-missions-tick';
import { createMissionTickLock, outsideTickLock, tickLockState } from '../mission-tick-lock';
import { tryAcquireMissionWriteLock } from '../mission-write-lock';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tick-lock-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A promise the test resolves by hand: the "slow call in flight". */
function gate() {
  let open: () => void = () => {};
  const done = new Promise<void>((r) => {
    open = r;
  });
  let enter: () => void = () => {};
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  return { done, open, entered, enter };
}

const RESULT: TickResult = { enabled: true, onErrorFailures: 0, missions: [] };

/** What the tick touched after the runner (the breaker pass, the claim of due wakes). */
const touched: string[] = [];
beforeEach(() => {
  touched.length = 0;
});

function tickWith(work: () => Promise<void>, warns: string[] = [], o: { waitMs?: number } = {}) {
  const runner = {
    tick: async () => {
      await work();
      return RESULT;
    },
    flushReports: async () => {},
  } as unknown as MissionRunner;
  return createMissionTick({
    guarded: (fn) => fn(),
    disposed: () => false,
    hasBuilt: () => true,
    readConstitution: async () => ({ missions: { enabled: true } }) as never,
    storage: { exists: async () => true },
    dbPath: join(dir, 'missions.db'),
    dataDir: dir,
    build: () => ({ runner, view: { getMission: () => null } }),
    breakerPass: async () => {
      touched.push('breaker');
      return async () => {};
    },
    wake: {
      claimDue: async () => {
        touched.push('claim');
        return () => {};
      },
    },
    reconcileQuietly: async () => {},
    reportLock: async (fn) => ({ held: true, value: fn() }),
    signal: new AbortController().signal,
    warn: (m) => warns.push(m),
    ...(o.waitMs !== undefined ? { writeLockWaitMs: o.waitMs } : {}),
  });
}

describe('the tick gives its write lock back during a slow call', () => {
  it('an owner write takes the lock at once while the call is in flight', async () => {
    const slow = gate();
    const ticking = tickWith(async () => {
      await outsideTickLock(async () => {
        slow.enter();
        await slow.done;
      });
    })();
    await slow.entered;
    // `waitMs: 0`: the tick's own lock would be refused here.
    const owner = await tryAcquireMissionWriteLock(dir, 0);
    expect(owner.ok).toBe(true);
    if (owner.ok) owner.release();
    slow.open();
    expect((await ticking).result).toEqual(RESULT);
    // The tick released its re-taken lock at the end: the next write is not blocked.
    const after = await tryAcquireMissionWriteLock(dir, 0);
    expect(after.ok).toBe(true);
    if (after.ok) after.release();
  });

  it('two overlapping outside calls: the lock is free while either runs and held once both end', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 40, release: first.release });
    const a = gate();
    const b = gate();
    const order: string[] = [];
    await held.run(async () => {
      const callA = outsideTickLock(async () => {
        a.enter();
        await a.done;
      }).then(() => order.push('a'));
      await a.entered;
      const callB = outsideTickLock(async () => {
        b.enter();
        await b.done;
      }).then(() => order.push('b'));
      await b.entered;
      // A ends first: it must not return "holding" while B still runs outside.
      a.open();
      await new Promise((r) => setTimeout(r, 20));
      expect(order).toEqual([]);
      const mid = await tryAcquireMissionWriteLock(dir, 0);
      expect(mid.ok).toBe(true);
      if (mid.ok) mid.release();
      b.open();
      await Promise.all([callA, callB]);
      expect(order).toHaveLength(2);
      const other = await tryAcquireMissionWriteLock(dir, 0);
      expect(other.ok).toBe(false);
      if (other.ok) other.release();
    });
    held.release();
    const free = await tryAcquireMissionWriteLock(dir, 0);
    expect(free.ok).toBe(true);
    if (free.ok) free.release();
  });

  it('an abandoned call never takes the lock again once the tick has ended', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 40, release: first.release });
    const slow = gate();
    let call: Promise<void> | undefined;
    await held.run(async () => {
      call = outsideTickLock(async () => {
        slow.enter();
        await slow.done;
      });
      call.catch(() => {});
      await slow.entered;
    });
    // The runner abandoned the run (`#bounded`) and the tick ended: the binding is closed.
    held.release();
    slow.open();
    await expect(call).rejects.toThrow('missions_lock_lost');
    const free = await tryAcquireMissionWriteLock(dir, 0);
    expect(free.ok).toBe(true);
    if (free.ok) free.release();
  });

  it('a closed binding never runs fn (L1)', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 40, release: first.release });
    let ran = false;
    await held.run(async () => {
      held.release();
      await expect(
        outsideTickLock(async () => {
          ran = true;
        }),
      ).rejects.toThrow('missions_lock_lost');
    });
    expect(ran).toBe(false);
  });

  it('a run the runner abandoned cannot go outside: the lock stays held and the call throws (M1)', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 40, release: first.release });
    const scope = tickLockState.scope();
    const abandoned = new AbortController();
    let ran = false;
    await held.run(async () => {
      await scope.enter(abandoned.signal, async () => {
        abandoned.abort();
        expect(tickLockState.lost()).toBe(true);
        await expect(
          outsideTickLock(async () => {
            ran = true;
          }),
        ).rejects.toThrow('missions_lock_lost');
      });
      // The live tick still holds the lock: nothing was given back.
      const other = await tryAcquireMissionWriteLock(dir, 0);
      expect(other.ok).toBe(false);
      if (other.ok) other.release();
    });
    expect(ran).toBe(false);
    held.release();
  });

  it('yielding is per run: only the run that is outside re-arms its own timeout (M1)', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 40, release: first.release });
    const a = tickLockState.scope();
    const b = tickLockState.scope();
    const slow = gate();
    await held.run(async () => {
      const call = a.enter(new AbortController().signal, () =>
        outsideTickLock(async () => {
          slow.enter();
          await slow.done;
        }),
      );
      await slow.entered;
      expect(a.yielding()).toBe(true);
      expect(b.yielding()).toBe(false);
      slow.open();
      await call;
      expect(a.yielding()).toBe(false);
    });
    held.release();
  });

  it('each waiter of a failed re-take gets its own error, with its own fn error as the cause (L3)', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 30, release: first.release });
    const a = gate();
    const b = gate();
    const boom = new Error('model down');
    const squatter: { release?: () => void } = {};
    let errA: unknown;
    let errB: unknown;
    await held.run(async () => {
      const callA = outsideTickLock(async () => {
        const other = await tryAcquireMissionWriteLock(dir, 0);
        if (other.ok) squatter.release = other.release;
        a.enter();
        await a.done;
        throw boom;
      }).catch((e) => {
        errA = e;
      });
      await a.entered;
      const callB = outsideTickLock(async () => {
        b.enter();
        await b.done;
      }).catch((e) => {
        errB = e;
      });
      await b.entered;
      a.open();
      b.open();
      await Promise.all([callA, callB]);
    });
    squatter.release?.();
    expect(errA).not.toBe(errB);
    expect((errA as Error).cause).toBe(boom);
    expect((errB as Error).cause).toBeUndefined();
    expect((errB as Error).message).toMatch(/^missions_busy/);
  });

  it('keeps fn error as the cause when the lock cannot be taken again', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 30, release: first.release });
    const boom = new Error('model down');
    const squatter: { release?: () => void } = {};
    let caught: unknown;
    await held.run(async () => {
      try {
        await outsideTickLock(async () => {
          const other = await tryAcquireMissionWriteLock(dir, 0);
          if (other.ok) squatter.release = other.release;
          throw boom;
        });
      } catch (err) {
        caught = err;
      }
    });
    squatter.release?.();
    expect(String((caught as Error).message)).toMatch(/^missions_busy/);
    expect((caught as Error).cause).toBe(boom);
  });

  it('holds the lock again once the call returns, so the next write is under it', async () => {
    const slow = gate();
    let heldAfter: boolean | undefined;
    const ticking = tickWith(async () => {
      await outsideTickLock(async () => {
        slow.enter();
        await slow.done;
      });
      const other = await tryAcquireMissionWriteLock(dir, 0);
      heldAfter = !other.ok;
      if (other.ok) other.release();
    })();
    await slow.entered;
    slow.open();
    await ticking;
    expect(heldAfter).toBe(true);
  });

  it('a lock that cannot be taken again ends the tick as skipped locked, with no breaker pass or claim', async () => {
    const warns: string[] = [];
    const slow = gate();
    const squatter: { release?: () => void } = {};
    const ticking = tickWith(
      async () => {
        try {
          await outsideTickLock(async () => {
            const other = await tryAcquireMissionWriteLock(dir, 0);
            if (other.ok) squatter.release = other.release;
            slow.enter();
            await slow.done;
          });
        } catch {
          // The runner reports the failed mission and goes on; the tick reads `lost()` afterwards.
        }
      },
      warns,
      { waitMs: 40 },
    )();
    await slow.entered;
    slow.open();
    const res = await ticking;
    squatter.release?.();
    expect(res).toMatchObject({ skipped: 'locked', message: 'missions_busy' });
    expect(warns).toHaveLength(1);
    expect(touched).toEqual([]);
  });

  it('an unbound caller just runs the call, and the state reads false', async () => {
    expect(await outsideTickLock(async () => 7)).toBe(7);
    expect(tickLockState.yielding()).toBe(false);
    expect(tickLockState.lost()).toBe(false);
  });

  it('reports yielding during the call, and a failed re-take marks the tick lost', async () => {
    const first = await tryAcquireMissionWriteLock(dir, 0);
    if (!first.ok) throw new Error('setup');
    const held = createMissionTickLock({ dataDir: dir, waitMs: 40, release: first.release });
    const slow = gate();
    let during: boolean | undefined;
    const squatter: { release?: () => void } = {};
    const run = held.run(async () => {
      const call = outsideTickLock(async () => {
        during = tickLockState.yielding();
        // Somebody else takes the lock and keeps it past the re-take wait.
        const other = await tryAcquireMissionWriteLock(dir, 0);
        if (other.ok) squatter.release = other.release;
        slow.enter();
        await slow.done;
      });
      await slow.entered;
      slow.open();
      await expect(call).rejects.toThrow(/^missions_busy/);
      expect(tickLockState.lost()).toBe(true);
      await expect(outsideTickLock(async () => 1)).rejects.toThrow('missions_lock_lost');
    });
    await run;
    expect(during).toBe(true);
    expect(held.lost()).toBe(true);
    squatter.release?.();
    // Nothing of the tick's is left to release.
    held.release();
    const free = await tryAcquireMissionWriteLock(dir, 0);
    expect(free.ok).toBe(true);
    if (free.ok) free.release();
  });
});
