import Anthropic from '@anthropic-ai/sdk';

/**
 * UBP-037 — bounded retry of an in-stream overloaded/rate-limit error. The SDK
 * retries a 429/529 HTTP response itself, but an SSE `error` event after HTTP
 * 200 reaches us as an `APIError` with no status that no SDK retry sees. Up to
 * 3 attempts, 500ms then 1500ms (+ up to 25% jitter) — the same shape as the
 * chain's pinned retry (`PINNED_MAX_ATTEMPTS`, packages/core/src/providers/
 * chained-provider.ts). Only while nothing has been yielded (a second stream
 * after a chunk would splice two answers), never after an abort, and not on a
 * chain hop (`maxRetries: 0`), where the chain's failover is the retry policy.
 */
export const IN_STREAM_MAX_ATTEMPTS = 3;
const IN_STREAM_BASE_DELAY_MS = 500;
const IN_STREAM_BACKOFF_FACTOR = 3;
const IN_STREAM_JITTER_RATIO = 0.25;

/** An SSE `error` event the SDK raised mid-stream: status-less, typed by body. */
export function inStreamErrorType(err: unknown): string | undefined {
  if (!(err instanceof Anthropic.APIError) || err.status !== undefined) return undefined;
  if (err.type) return err.type;
  if (/overloaded_error/.test(err.message)) return 'overloaded_error';
  if (/rate_limit_error/.test(err.message)) return 'rate_limit_error';
  return undefined;
}

export function isTransientStreamError(err: unknown): boolean {
  const type = inStreamErrorType(err);
  return type === 'overloaded_error' || type === 'rate_limit_error';
}

export function inStreamRetryDelayMs(retry: number): number {
  const base = IN_STREAM_BASE_DELAY_MS * IN_STREAM_BACKOFF_FACTOR ** (retry - 1);
  return base + Math.random() * base * IN_STREAM_JITTER_RATIO;
}

/** Resolves after `ms`, or rejects the moment `signal` fires. */
export function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
