// Short sha256 hashes for tags and telemetry: a workspace key embeds a session
// or goal id, so it leaves the process only hashed.

import { createHash } from 'node:crypto';

/** The first `n` hex characters of sha256(`s`). */
export function shortHash(s: string, n: number): string {
  return createHash('sha256').update(s).digest('hex').slice(0, n);
}

/**
 * A workspace key's hash. The box tag `ethos.workspace` (manager.ts) and the
 * `sandbox.lifecycle` event's `workspace` field (packages/wiring) both use it,
 * so a box and its events correlate.
 */
export function workspaceHash(key: string): string {
  return shortHash(key, 16);
}
