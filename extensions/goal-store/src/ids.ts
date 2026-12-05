// Goal-store id generation and the canonical JSON used to hash a creator-supplied spec.
//
// Split out of index.ts to hold the source-size gate; the code is unchanged.
import { randomUUID } from 'node:crypto';

export function shortId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

export function newGoalId(): string {
  return `g_${shortId()}`;
}

export function newAttemptId(): string {
  return `ga_${shortId()}`;
}

export function newEvidenceId(): string {
  return `ev_${shortId()}`;
}

/**
 * Canonical JSON for hashing a creator-supplied spec: object keys sorted by
 * UTF-16 code unit, no whitespace, strings and keys NFC-normalised,
 * `undefined` keys dropped. goal-store must not depend on goal-verifier, so
 * this is a private copy; `goal-verifier/src/canonical.ts` (Task B2) must
 * produce identical output, pinned by a test in B2.
 */
export function stableStringify(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('stableStringify: non-finite number is not canonicalisable');
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string'
      ? JSON.stringify(value.normalize('NFC'))
      : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [k.normalize('NFC'), v] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}
