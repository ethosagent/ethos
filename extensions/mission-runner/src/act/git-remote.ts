/**
 * The one spelling of a local bare-repo remote the grant gate matches: an absolute POSIX path with
 * doubled and trailing slashes removed. Returns `null` for anything else: a URL (`https://`, `ssh://`,
 * `file://`, scp-style `host:path`), a relative or `~` path, a `.` or `..` segment, a backslash, a
 * control character, or the root. A `null` never matches a grant.
 * Limitation: symlinks are not resolved (a pure function does no I/O), so two spellings of one
 * directory through a link are two different remotes; the grant names one and only it matches.
 * A byte-identical copy lives in `extensions/tools-missions/src/git-remote.ts` because an extension
 * may not import a sibling extension and `@ethosagent/types` is a frozen published surface
 * (`p5-exports` parity); `grant-git-remote.test.ts` and `git-push.test.ts` run the same table.
 */
export function normalizeGitRemotePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f\\]/.test(raw) || raw.includes('://')) return null;
  const parts = raw.split('/').filter((p) => p !== '');
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return null;
  return `/${parts.join('/')}`;
}
