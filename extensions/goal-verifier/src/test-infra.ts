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

const GO_TEST_GLOB = '**/*_test.go';
const TEST_KEY = /test/i;

interface PathKey {
  /** Canonical path in original case; what reasons print. */
  display: string;
  /** NFC + lowercase; what every comparison reads. */
  key: string;
  segs: string[];
}

/**
 * The single path boundary: canonical relative path, or null when it cannot be
 * made one. Converts `\` to `/`, drops '' and `.` segments, resolves `..`
 * against the previous segment. A `..` escaping the root, or an absolute path
 * (leading `/` or `X:`), is non-canonical; detectTestInfraChanges reports it
 * fail-closed as the reason `non-canonical path: <original>`.
 * The absolute check stays local: spec.ts relPathProblem also refuses empty
 * paths, any `..` and glob characters, which would change accepted inputs.
 */
function toKey(raw: string): PathKey | null {
  const slashed = raw.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null;
  const out: string[] = [];
  for (const seg of slashed.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  const display = out.join('/');
  const key = display.normalize('NFC').toLowerCase();
  return { display, key, segs: key.split('/') };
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

const COMPILED_GLOBS: ReadonlyArray<{ glob: string; pat: string[]; isGoTest: boolean }> =
  TEST_INFRA_GLOBS.filter((g) => g !== '**/package.json').map((glob) => ({
    glob,
    pat: glob.toLowerCase().split('/'),
    isGoTest: glob === GO_TEST_GLOB,
  })); // package.json is flagged only through script diffs

/**
 * Relative-glob match, case-insensitive (macOS and Windows filesystems are).
 * `**` as a whole segment spans zero or more segments; `*` stays inside one.
 * Assumes at most one `**` per pattern: each extra `**` multiplies the
 * backtracking by the segment count, and every TEST_INFRA_GLOBS entry has one.
 */
export function globMatches(glob: string, path: string): boolean {
  const k = toKey(path);
  return k !== null && matchSegments(glob.toLowerCase().split('/'), 0, k.segs, 0);
}

/**
 * Limitations: changedPaths are expected from git (NFC on macOS); Windows
 * trailing-dot/space names and 8.3 short names are not detected; toLowerCase
 * is not full Unicode case folding.
 */
export function detectTestInfraChanges(i: {
  changedPaths: readonly string[];
  lockFiles: readonly string[];
  packageJsonScriptDiffs: ReadonlyArray<{ path: string; keys: string[] }>;
}): string[] {
  const reasons = new Set<string>();
  const locked = new Set<string>();
  for (const f of i.lockFiles) {
    // Enforcer: spec.ts readPathList -> relPathProblem refuses absolute paths,
    // `..`, backslash and NUL before lockFiles reach here; null is skipped.
    const k = toKey(f);
    if (k !== null) locked.add(k.key);
  }
  for (const raw of i.changedPaths) {
    const k = toKey(raw);
    if (k === null) {
      reasons.add(`non-canonical path: ${raw}`);
      continue;
    }
    const isLocked = locked.has(k.key);
    if (isLocked) reasons.add(`locked file changed: ${k.display}`);
    for (const g of COMPILED_GLOBS) {
      if (g.isGoTest && isLocked) continue;
      if (matchSegments(g.pat, 0, k.segs, 0)) {
        reasons.add(`test infra changed: ${k.display} (${g.glob})`);
      }
    }
  }
  for (const d of i.packageJsonScriptDiffs) {
    const k = toKey(d.path);
    if (k === null) {
      reasons.add(`non-canonical path: ${d.path}`);
      continue;
    }
    const keys = [...new Set(d.keys.filter((x) => TEST_KEY.test(x)))].sort();
    if (keys.length > 0) {
      reasons.add(`package.json test script changed: ${k.display} (${keys.join(', ')})`);
    }
  }
  return [...reasons].sort();
}

const PACKAGE_JSON = /(^|\/)package\.json$/i;
const KEY_LINE = /^[+-]\s*"([^"]+)"\s*:/;

/**
 * The `packageJsonScriptDiffs` input of `detectTestInfraChanges`, from what the sandbox hands the
 * verifier: the changed paths, the git diff text and the CURRENT content of each changed
 * package.json. There is no baseline copy of package.json, so it reads the diff:
 *  - a changed `"key":` line (added or removed) whose key mentions "test" counts when the key is
 *    a script of the current file, or was removed (a deleted `test` script);
 *  - a package.json with no block in the diff text (no git, or the text was cut) falls back to
 *    its current test scripts, fail-closed.
 * A dependency such as `"vitest": "^1"` is not a script, so adding one is not a script change.
 * Pinned by test-infra.test.ts "package.json script diffs".
 */
export function packageJsonScriptDiffs(i: {
  changedPaths: readonly string[];
  diffText: string;
  current: ReadonlyMap<string, string>;
}): Array<{ path: string; keys: string[] }> {
  const out: Array<{ path: string; keys: string[] }> = [];
  for (const path of i.changedPaths) {
    if (!PACKAGE_JSON.test(path)) continue;
    const currentScripts = scriptKeys(i.current.get(path));
    const block = diffBlock(i.diffText, path);
    let keys: string[];
    if (block === null) {
      keys = currentScripts.filter((k) => TEST_KEY.test(k));
    } else {
      keys = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('+++') || line.startsWith('---')) continue;
        const m = KEY_LINE.exec(line);
        const key = m?.[1];
        if (key === undefined || !TEST_KEY.test(key)) continue;
        if (line.startsWith('-') || currentScripts.includes(key)) keys.push(key);
      }
    }
    if (keys.length > 0) out.push({ path, keys });
  }
  return out;
}

function scriptKeys(text: string | undefined): string[] {
  if (text === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || !('scripts' in parsed)) return [];
  const scripts = parsed.scripts;
  return typeof scripts === 'object' && scripts !== null ? Object.keys(scripts) : [];
}

/** The text of one file's section in a `git diff`, or null when it has none. */
function diffBlock(diffText: string, path: string): string | null {
  const head = `diff --git a/${path} b/${path}`;
  const at = diffText.indexOf(head);
  if (at === -1) return null;
  const next = diffText.indexOf('\ndiff --git ', at + head.length);
  return diffText.slice(at, next === -1 ? undefined : next);
}
