// Review 3, H1: the tick gives its write lock back while a Think turn or a git call runs, so an owner
// pause or save does not wait for it (`missions_busy`) and the tick takes the lock again before its
// next write. Enforcers: `outsideTickLock` / `createMissionTickLock` (mission-tick-lock.ts),
// `createMissionTick` (binds it), `createMissionThinkTurn` (the model call runs outside it, the hold
// and the settle inside), `outsideTick` on the host git exec.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MissionRunner, TickResult } from '@ethosagent/mission-runner';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMissionTick } from '../compose-missions-tick';
import {
  createMissionTickLock,
  outsideTick,
  outsideTickLock,
  tickLockState,
} from '../mission-tick-lock';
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
    build: () => ({ runner }),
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

  it('a slow git exec (a landing) runs outside the lock, through outsideTick', async () => {
    const slow = gate();
    const git = outsideTick(async (args: string[]) => {
      slow.enter();
      await slow.done;
      return `ran ${args.join(' ')}`;
    });
    let out: string | undefined;
    const ticking = tickWith(async () => {
      out = await git(['push']);
    })();
    await slow.entered;
    const owner = await tryAcquireMissionWriteLock(dir, 0);
    expect(owner.ok).toBe(true);
    if (owner.ok) owner.release();
    slow.open();
    await ticking;
    expect(out).toBe('ran push');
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
    expect(await outsideTick(async (a: number) => a + 1)(1)).toBe(2);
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
