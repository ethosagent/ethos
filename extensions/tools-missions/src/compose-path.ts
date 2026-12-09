import { posix } from 'node:path';

/**
 * The one spelling of a compose file path a `local` deploy grant matches: relative to the
 * workspace, POSIX, no `..` that leaves it, characters `[A-Za-z0-9._/-]` only (so it can sit inside
 * a `deploy:local:<port>:<compose>` target and in an argv word without a `:` or a leading `-`).
 * Anything else (absolute, `~`, backslash, space, `.` alone, a leading dash) is `null` and never
 * matches a grant.
 * The same function as `extensions/mission-runner/src/act/compose-path.ts` (the grant gate's
 * side): an extension may not import a sibling extension. Each copy has its own path table: this
 * one in `__tests__/deploy-local.test.ts`, the gate's in mission-runner `deploy-gate.test.ts`.
 * Limitation: no test compares the two copies with each other.
 */
export function normalizeComposePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200) return null;
  if (!/^[A-Za-z0-9._/-]+$/.test(raw) || raw.startsWith('/')) return null;
  const n = posix.normalize(raw);
  if (n === '.' || n === '..' || n.startsWith('../') || n.endsWith('/') || n.startsWith('-')) {
    return null;
  }
  return n;
}
