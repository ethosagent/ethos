import { posix } from 'node:path';

/**
 * The one spelling of a compose file path a `local` deploy grant matches: relative to the
 * workspace, POSIX, no `..` that leaves it, characters `[A-Za-z0-9._/-]` only (so it can sit inside
 * a `deploy:local:<port>:<compose>` target and in an argv word without a `:` or a leading `-`).
 * Anything else (absolute, `~`, backslash, space, `.` alone, a leading dash) is `null` and never
 * matches a grant.
 * A byte-identical copy of `extensions/mission-runner/src/act/compose-path.ts` (the grant gate's
 * side): an extension may not import a sibling extension. `grant-deploy-local.test.ts` and
 * `deploy-local.test.ts` run the same table against both copies.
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
