import { createHash } from 'node:crypto';
import { Semaphore } from './semaphore';

export interface PoolOptions {
  concurrency: number;
  signal?: AbortSignal;
  order?: { seed: string };
  onSettled?: (done: number, total: number) => void;
}

const neverAborted = new AbortController().signal;

function sha256CounterRng(seed: string): () => number {
  let counter = 0;
  return () => {
    const hash = createHash('sha256')
      .update(seed)
      .update('\0')
      .update(String(counter++))
      .digest();
    return hash.readUInt32BE(0) / 0x1_0000_0000;
  };
}

function seededOrder<T>(items: readonly T[], seed: string): readonly T[] {
  const arr = [...items];
  const rand = sha256CounterRng(seed);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const atI = arr[i];
    const atJ = arr[j];
    if (atI === undefined || atJ === undefined) continue;
    arr[i] = atJ;
    arr[j] = atI;
  }
  return arr;
}

export async function runPool<T>(
  items: readonly T[],
  fn: (item: T, signal: AbortSignal) => Promise<void>,
  opts: PoolOptions,
): Promise<{ started: number; stopped: boolean }> {
  const signal = opts.signal ?? neverAborted;
  const total = items.length;
  const work = opts.order ? seededOrder(items, opts.order.seed) : items;
  const sem = new Semaphore(opts.concurrency);
  const promises: Promise<void>[] = [];
  let started = 0;
  let settled = 0;
  let stoppedEarly = false;

  for (const item of work) {
    if (signal.aborted) {
      stoppedEarly = true;
      break;
    }

    promises.push(
      (async () => {
        await sem.acquire();
        try {
          if (signal.aborted) return;
          started++;
          try {
            await fn(item, signal);
          } catch {
            // A throwing fn must not stop the pool.
          }
        } finally {
          sem.release();
          settled++;
          opts.onSettled?.(settled, total);
        }
      })(),
    );
  }

  await Promise.allSettled(promises);
  const stopped = stoppedEarly || (signal.aborted && started < total);
  return { started, stopped };
}