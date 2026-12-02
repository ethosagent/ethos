import { describe, expect, it } from 'vitest';
import { runPool } from '../pool';

describe('runPool', () => {
  it('in-flight count never exceeds concurrency', async () => {
    const concurrency = 2;
    const items = Array.from({ length: 8 }, (_, i) => i);
    let inFlight = 0;
    let maxInFlight = 0;

    await runPool(
      items,
      async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => setImmediate(resolve));
        inFlight--;
      },
      { concurrency },
    );

    expect(maxInFlight).toBeLessThanOrEqual(concurrency);
  });

  it('abort stops new starts while in-flight items finish', async () => {
    const ac = new AbortController();
    const items = [1, 2, 3, 4, 5];
    const started: number[] = [];
    const finished: number[] = [];
    let unblockFirst: (() => void) | undefined;

    const poolPromise = runPool(
      items,
      async (item) => {
        started.push(item);
        if (item === 1) {
          ac.abort();
          await new Promise<void>((resolve) => {
            unblockFirst = resolve;
          });
        }
        finished.push(item);
      },
      { concurrency: 1, signal: ac.signal },
    );

    await new Promise<void>((resolve) => {
      const tick = () => {
        if (unblockFirst) {
          unblockFirst();
          resolve();
        } else {
          setImmediate(tick);
        }
      };
      tick();
    });

    const result = await poolPromise;

    expect(result.stopped).toBe(true);
    expect(started).toEqual([1]);
    expect(finished).toEqual([1]);
  });

  it('onSettled done matches fn calls when aborted mid-run', async () => {
    const ac = new AbortController();
    const items = [1, 2, 3, 4, 5];
    let fnCalls = 0;
    let lastSettledDone = 0;
    let unblockFirst: (() => void) | undefined;

    const poolPromise = runPool(
      items,
      async (item) => {
        fnCalls++;
        if (item === 1) {
          ac.abort();
          await new Promise<void>((resolve) => {
            unblockFirst = resolve;
          });
        }
      },
      {
        concurrency: 1,
        signal: ac.signal,
        onSettled: (done, total) => {
          lastSettledDone = done;
          expect(done).toBe(fnCalls);
          expect(done).toBeLessThan(total);
        },
      },
    );

    await new Promise<void>((resolve) => {
      const tick = () => {
        if (unblockFirst) {
          unblockFirst();
          resolve();
        } else {
          setImmediate(tick);
        }
      };
      tick();
    });

    const result = await poolPromise;

    expect(result.stopped).toBe(true);
    expect(result.started).toBe(1);
    expect(result.started).toBeLessThan(items.length);
    expect(lastSettledDone).toBe(fnCalls);
    expect(fnCalls).toBe(1);
  });

  it('seeded order is deterministic across calls and differs between seeds', async () => {
    const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

    const collect = async (seed: string): Promise<string[]> => {
      const order: string[] = [];
      await runPool(
        items,
        async (item) => {
          order.push(item);
        },
        { concurrency: 1, order: { seed } },
      );
      return order;
    };

    const first = await collect('eval-seed-1');
    const second = await collect('eval-seed-1');
    const other = await collect('eval-seed-2');

    expect(second).toEqual(first);
    expect(other).not.toEqual(first);
    expect(new Set(other)).toEqual(new Set(items));
  });

  it('fn that throws does not stop the pool', async () => {
    const items = [1, 2, 3];
    const settled: number[] = [];

    await runPool(
      items,
      async (item) => {
        if (item === 2) throw new Error('boom');
        settled.push(item);
      },
      { concurrency: 2 },
    );

    expect(settled.sort((a, b) => a - b)).toEqual([1, 3]);
  });
});
