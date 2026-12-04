// Test-infrastructure tamper detection (Decision D5). Pure: no I/O, no regex
// built from input. Enforcer for the `test_infra_changed` flag.

export const TEST_INFRA_GLOBS: readonly string[] = [
  '**/conftest.py',
  '**/pytest.ini',
  '**/setup.cfg',
  '**/tox.ini',
  '**/pyproject.toml',
  '**/vitest.config.*',
  '**/vitest.workspace.*',
  '**/jest.config.*',
  '**/jest.setup.*',
  '**/.mocharc*',
  '**/karma.conf.*',
  '**/package.json',
  '**/go.mod',
  '**/*_test.go',
];

const PACKAGE_JSON_GLOB = '**/package.json';
const GO_TEST_GLOB = '**/*_test.go';
const TEST_KEY = /test/i;

function normalizePath(p: string): string {
  let out = p.replace(/\\/g, '/');
  while (out.startsWith('./')) out = out.slice(2);
  return out;
}

/**
 * Canonical relative path, or null when it cannot be made one. Converts `\` to
 * `/`, drops '' and `.` segments, resolves `..` against the previous segment.
 * A `..` escaping the root, or an absolute path (leading `/` or `X:`), is
 * non-canonical; detectTestInfraChanges reports it fail-closed as the reason
 * `non-canonical path: <original>`.
 */
function canonicalize(p: string): string | null {
  const slashed = p.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null;
  const out: string[] = [];
  for (const seg of slashed.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.pop() === undefined) return null;
    } else {
      out.push(seg);
    }
  }
  return out.join('/');
}

/** Single-segment wildcard match: `*` matches any run, never `/` (segments hold none). O(n*m) worst case. */
function segmentMatches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === '*') {
      starP = p++;
      starT = t;
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (starP !== -1) {
      p = starP + 1;
      t = ++starT;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

function matchSegments(
  pat: readonly string[],
  pi: number,
  segs: readonly string[],
  si: number,
): boolean {
  if (pi === pat.length) return si === segs.length;
  if (pat[pi] === '**') {
    for (let k = si; k <= segs.length; k++) {
      if (matchSegments(pat, pi + 1, segs, k)) return true;
    }
    return false;
  }
  const seg = segs[si];
  if (seg === undefined || !segmentMatches(pat[pi] as string, seg)) return false;
  return matchSegments(pat, pi + 1, segs, si + 1);
}

/**
 * Relative-glob match, case-insensitive (macOS and Windows filesystems are).
 * `**` as a whole segment spans zero or more segments; `*` stays inside one.
 * Assumes at most one `**` per pattern: each extra `**` multiplies the
 * backtracking by the segment count, and every TEST_INFRA_GLOBS entry has one.
 */
export function globMatches(glob: string, path: string): boolean {
  const pat = glob.toLowerCase().split('/');
  const segs = normalizePath(path).toLowerCase().split('/');
  return matchSegments(pat, 0, segs, 0);
}

export function detectTestInfraChanges(i: {
  changedPaths: readonly string[];
  lockFiles: readonly string[];
  packageJsonScriptDiffs: ReadonlyArray<{ path: string; keys: string[] }>;
}): string[] {
  const reasons = new Set<string>();
  const locked = new Set<string>();
  for (const f of i.lockFiles) {
    const c = canonicalize(f);
    if (c !== null) locked.add(c.toLowerCase());
  }
  for (const raw of i.changedPaths) {
    const path = canonicalize(raw);
    if (path === null) {
      reasons.add(`non-canonical path: ${raw}`);
      continue;
    }
    const folded = path.toLowerCase();
    if (locked.has(folded)) reasons.add(`locked file changed: ${path}`);
    for (const glob of TEST_INFRA_GLOBS) {
      if (glob === PACKAGE_JSON_GLOB) continue; // flagged only through script diffs
      if (glob === GO_TEST_GLOB && locked.has(folded)) continue;
      if (globMatches(glob, path)) reasons.add(`test infra changed: ${path} (${glob})`);
    }
  }
  for (const d of i.packageJsonScriptDiffs) {
    const keys = [...new Set(d.keys.filter((k) => TEST_KEY.test(k)))].sort();
    if (keys.length > 0) {
      reasons.add(
        `package.json test script changed: ${normalizePath(d.path)} (${keys.join(', ')})`,
      );
    }
  }
  return [...reasons].sort();
}
