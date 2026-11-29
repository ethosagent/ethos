import type { ExecChunk } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { callbackStreamToChunks, memoizeUntilReject } from '../provider-helpers';

async function drain(s: AsyncIterable<ExecChunk>): Promise<ExecChunk[]> {
  const out: ExecChunk[] = [];
  for await (const c of s) out.push(c);
  return out;
}

describe('callbackStreamToChunks', () => {
  it('yields callback output in order, then the exit chunk', async () => {
    const chunks = await drain(
      callbackStreamToChunks(async (sink) => {
        sink.stdout('a');
        await new Promise((r) => setTimeout(r, 1));
        sink.stderr('b');
        sink.stdout('c');
        return { exitCode: 3 };
      }),
    );
    expect(chunks).toEqual([
      { stream: 'stdout', data: 'a' },
      { stream: 'stderr', data: 'b' },
      { stream: 'stdout', data: 'c' },
      { stream: 'exit', code: 3 },
    ]);
  });

  it('a rejected run yields what was pushed, then throws through mapError; no exit chunk', async () => {
    const seen: ExecChunk[] = [];
    const stream = callbackStreamToChunks(
      async (sink) => {
        sink.stdout('partial');
        throw new Error('sdk boom');
      },
      (err) => new Error(`mapped: ${(err as Error).message}`),
    );
    await expect(
      (async () => {
        for await (const c of stream) seen.push(c);
      })(),
    ).rejects.toThrow('mapped: sdk boom');
    expect(seen).toEqual([{ stream: 'stdout', data: 'partial' }]);
  });

  it('starts nothing until iterated', async () => {
    let started = false;
    const stream = callbackStreamToChunks(async () => {
      started = true;
      return { exitCode: 0 };
    });
    await Promise.resolve();
    expect(started).toBe(false);
    await drain(stream);
    expect(started).toBe(true);
  });
});

describe('memoizeUntilReject', () => {
  it('shares one pending or resolved value; a rejection is retried on the next call', async () => {
    let calls = 0;
    let fail = true;
    const get = memoizeUntilReject(async () => {
      calls++;
      if (fail) throw new Error('no key');
      return 'client';
    });
    await expect(get()).rejects.toThrow('no key');
    fail = false;
    const [a, b] = await Promise.all([get(), get()]);
    expect([a, b, calls]).toEqual(['client', 'client', 2]);
    await get();
    expect(calls).toBe(2);
  });
});
