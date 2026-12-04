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

/** Relative-glob match. `**` as a whole segment spans zero or more segments; `*` stays inside one. */
export function globMatches(glob: string, path: string): boolean {
  const pat = glob.split('/');
  const segs = normalizePath(path).split('/');
  return matchSegments(pat, 0, segs, 0);
}

export function detectTestInfraChanges(i: {
  changedPaths: readonly string[];
  lockFiles: readonly string[];
  packageJsonScriptDiffs: ReadonlyArray<{ path: string; keys: string[] }>;
}): string[] {
  const reasons = new Set<string>();
  const locked = new Set(i.lockFiles.map(normalizePath));
  for (const raw of i.changedPaths) {
    const path = normalizePath(raw);
    if (locked.has(path)) reasons.add(`locked file changed: ${path}`);
    for (const glob of TEST_INFRA_GLOBS) {
      if (glob === PACKAGE_JSON_GLOB) continue; // flagged only through script diffs
      if (glob === GO_TEST_GLOB && locked.has(path)) continue;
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
