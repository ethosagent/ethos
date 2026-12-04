// Host-side resolution of the git seed ref (plan 08 S7 step 1, Task 1.3):
// `resolveRemoteRef` (extensions/execution-sandbox/src/seed.ts) bound to the
// host `fetch`, bounded by a timeout. Any failure (DNS, TLS, a non-2xx, a
// timeout) is "unresolved", which the seed engine turns into a plain clone
// with no snapshot reuse: a flaky ref lookup costs a clone, never a failed
// workspace create. An answer (resolved or not) is reused per (url, ref) for
// `SEED_REF_CACHE_MS`, and concurrent asks share one request, so an eval fan-out
// does not hit the git host once per case. Pinned by
// `__tests__/sandbox-seed-wiring.test.ts` ("host ref resolution cache").

import { type ResolveRemoteRef, resolveRemoteRef } from '@ethosagent/execution-sandbox';
import type { Logger } from '@ethosagent/types';

/** How long one `info/refs` request may take before the ref counts as unresolved. */
export const SEED_REF_TIMEOUT_MS = 10_000;

/** How long one ref answer is reused: a branch moving within it seeds the older commit. */
export const SEED_REF_CACHE_MS = 30_000;

export function hostRefResolver(opts: {
  fetch?: typeof fetch;
  logger: Logger;
  timeoutMs?: number;
  clock?: () => number;
}): ResolveRemoteRef {
  const clock = opts.clock ?? Date.now;
  const cache = new Map<string, { at: number; sha: Promise<string | null> }>();
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const ms = opts.timeoutMs ?? SEED_REF_TIMEOUT_MS;
  const bounded: typeof fetch = (input, init) =>
    fetchFn(input, { ...init, signal: AbortSignal.timeout(ms) });
  const lookup = async (url: string, ref: string, token: string | undefined) => {
    try {
      return await resolveRemoteRef(url, ref, token, bounded);
    } catch (err) {
      opts.logger.warn('sandbox seed: the ref did not resolve on the host; cloning instead', {
        error: String(err),
      });
      return null;
    }
  };
  return (url, ref, token) => {
    const key = `${url}\n${ref}`;
    const now = clock();
    for (const [k, v] of cache) if (now - v.at >= SEED_REF_CACHE_MS) cache.delete(k);
    const have = cache.get(key);
    if (have) return have.sha;
    const sha = lookup(url, ref, token);
    cache.set(key, { at: now, sha });
    return sha;
  };
}
