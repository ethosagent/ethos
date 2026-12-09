/**
 * The one spelling of a local bare-repo remote `git_push` accepts: an absolute POSIX path with
 * doubled and trailing slashes removed, else `null` (URL, relative or `~` path, `.`/`..` segment,
 * backslash, control character, root). Symlinks are not resolved.
 * A byte-identical copy of `extensions/mission-runner/src/act/git-remote.ts` (the grant gate's
 * side): an extension may not import a sibling extension. `grant-git-remote.test.ts` and
 * `git-push.test.ts` run the same cases against both copies.
 */
export function normalizeGitRemotePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f\\]/.test(raw) || raw.includes('://')) return null;
  const parts = raw.split('/').filter((p) => p !== '');
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return null;
  return `/${parts.join('/')}`;
}
