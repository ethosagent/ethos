// Provider-agnostic helpers for `SandboxProvider` adapters (plan 08 Task 1.1, lifted from
// @ethosagent/execution-e2b so Wave 2's callback-style SDKs reuse them). Pure; pinned by
// `__tests__/provider-helpers.test.ts`.

import type { ExecChunk } from '@ethosagent/types';

/** Where a callback-style SDK run pushes its output. */
export interface ExecSink {
  stdout(data: string): void;
  stderr(data: string): void;
}

/**
 * An SDK that reports output through `onStdout`/`onStderr` callbacks and resolves with the exit
 * code, as the port's chunk stream: every callback chunk in order, then one `exit` chunk. A
 * rejected run rethrows through `mapError` (the SDK error as the port's typed error) after the
 * chunks already pushed. Nothing starts until the stream is iterated.
 */
export function callbackStreamToChunks(
  start: (sink: ExecSink) => Promise<{ exitCode: number }>,
  mapError: (err: unknown) => unknown = (err) => err,
): AsyncIterable<ExecChunk> {
  return (async function* (): AsyncGenerator<ExecChunk> {
    const queue: ExecChunk[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let exitCode = -1;
    let failure: unknown;
    let failed = false;
    const push = (chunk: ExecChunk) => {
      queue.push(chunk);
      wake?.();
    };
    const running = Promise.resolve()
      .then(() =>
        start({
          stdout: (data) => push({ stream: 'stdout', data }),
          stderr: (data) => push({ stream: 'stderr', data }),
        }),
      )
      .then(
        (r) => {
          exitCode = r.exitCode;
        },
        (err: unknown) => {
          failed = true;
          failure = err;
        },
      )
      .finally(() => {
        done = true;
        wake?.();
      });
    for (;;) {
      for (let next = queue.shift(); next; next = queue.shift()) yield next;
      if (done) break;
      await new Promise<void>((r) => {
        wake = r;
      });
      wake = undefined;
    }
    await running;
    if (failed) throw mapError(failure);
    yield { stream: 'exit', code: exitCode };
  })();
}

/**
 * `make()` once, shared by every caller while it is pending or resolved; a rejection is not
 * kept, so the next call tries again (a client built from a vault key that was not set yet).
 */
export function memoizeUntilReject<T>(make: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (pending) return pending;
    const p = make();
    pending = p;
    p.catch(() => {
      if (pending === p) pending = undefined;
    });
    return p;
  };
}
