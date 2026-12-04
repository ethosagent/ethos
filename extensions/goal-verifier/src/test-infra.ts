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
  // Installer and tool configuration that can redirect or replace the test runner (P22).
  '**/.npmrc',
  '**/.yarnrc',
  '**/.yarnrc.yml',
  '**/.pnpmfile.cjs',
  '**/pnpm-workspace.yaml',
  '**/.gitattributes',
];

const GO_TEST_GLOB = '**/*_test.go';
/** Installed dependencies are code the check runs: any path with this segment is test infrastructure (P22). */
const NODE_MODULES = 'node_modules';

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
 * A worker that changes installed dependencies (any `node_modules` path) or installer configuration
 * (`.npmrc`, `.yarnrc*`, `.pnpmfile.cjs`, `pnpm-workspace.yaml`, `.gitattributes`) fails with
 * `test_infra_changed`: a patched test runner could forge a passing report. A check that needs new
 * dependencies must install them in its own `run` command. Pinned by verifier.test.ts "E4".
 *
 * Limitations: changedPaths come from the content-hash listing (P20, NFC on macOS); Windows
 * trailing-dot/space names and 8.3 short names are not detected; toLowerCase
 * is not full Unicode case folding.
 */
export function detectTestInfraChanges(i: {
  changedPaths: readonly string[];
  lockFiles: readonly string[];
  /** Reasons from `packageScriptChanges`: the parsed package.json scripts compared with the baseline copy. */
  packageScriptReasons?: readonly string[];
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
    if (k.segs.includes(NODE_MODULES)) {
      reasons.add(`test infra changed: ${k.display} (${NODE_MODULES})`);
    }
  }
  for (const r of i.packageScriptReasons ?? []) reasons.add(r);
  return [...reasons].sort();
}

// ---- package.json scripts: parsed baseline vs parsed current, never diff text (decisions P22) ----

/** Matches a package.json outside any node_modules (those are covered by the node_modules rule above). */
export function isPackageJsonPath(path: string): boolean {
  const k = toKey(path);
  if (k === null) return false;
  return k.segs[k.segs.length - 1] === 'package.json' && !k.segs.includes(NODE_MODULES);
}

/** `scripts` of one package.json, or 'unparsable' when the text is not JSON, not an object, or `scripts` is not an object. */
export type PackageScripts = Record<string, unknown> | 'unparsable';

export function parsePackageScripts(text: string): PackageScripts {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'unparsable';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'unparsable';
  const scripts: unknown = 'scripts' in parsed ? parsed.scripts : undefined;
  if (scripts === undefined) return {};
  if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts))
    return 'unparsable';
  return { ...scripts };
}

/** The baseline copy: every package.json (outside node_modules) at capture time, by path. A missing path had none. */
export interface ScriptsSnapshot {
  v: 1;
  packages: Record<string, PackageScripts>;
}

const sortedEntries = (o: Record<string, unknown>): string =>
  JSON.stringify(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * Reasons for every package.json whose `scripts` differ from the baseline. `current` maps each path to
 * its text, or to null when it is gone or could not be read. Fails closed: a parse failure on either
 * side, or an unreadable file that existed at baseline, is a reason. An absent file counts as no
 * scripts, so adding a package.json with scripts, or deleting one that had them, is a change.
 * Adding a dependency leaves `scripts` unchanged and is not a reason.
 * Pinned by test-infra.test.ts "package.json scripts" and verifier.test.ts E1-E4.
 */
export function packageScriptChanges(i: {
  baseline: ScriptsSnapshot;
  current: ReadonlyMap<string, string | null>;
}): string[] {
  const reasons: string[] = [];
  const paths = new Set<string>([...Object.keys(i.baseline.packages), ...i.current.keys()]);
  for (const path of paths) {
    const k = toKey(path);
    if (k === null) {
      reasons.push(`non-canonical path: ${path}`);
      continue;
    }
    const before = i.baseline.packages[path] ?? {};
    const text = i.current.get(path);
    const after: PackageScripts =
      text === null || text === undefined ? {} : parsePackageScripts(text);
    if (before === 'unparsable' || after === 'unparsable') {
      reasons.push(`package.json unparsable: ${k.display}`);
    } else if (sortedEntries(before) !== sortedEntries(after)) {
      reasons.push(`package.json scripts changed: ${k.display}`);
    }
  }
  return reasons;
}
