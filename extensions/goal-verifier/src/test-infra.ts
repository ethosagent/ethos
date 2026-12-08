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
  // Runner and transform configuration the locked test loads (P27).
  '**/vite.config.*',
  '**/vitest.setup.*',
  '**/setupTests.*',
  '**/babel.config.*',
  '**/.babelrc*',
  // Lockfiles: an install in `run` follows a worker-edited lockfile or `file:` spec (P27).
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/bun.lockb',
  '**/bun.lock',
  '**/poetry.lock',
  '**/Pipfile.lock',
  '**/uv.lock',
  '**/go.sum',
  '**/Cargo.lock',
  // Yarn PnP, Go workspaces, Python start-up hooks (P27).
  '**/.pnp.cjs',
  '**/.pnp.loader.mjs',
  '**/go.work',
  '**/go.work.sum',
  '**/*.pth',
  '**/sitecustomize.py',
  '**/usercustomize.py',
  // Python requirement files and Pipfile (a pip install in `run` follows them like a lockfile), Yarn 2 PnP,
  // ava and swc configuration the locked test loads.
  '**/requirements*.txt',
  '**/Pipfile',
  '**/.pnp.js',
  '**/ava.config.*',
  '**/.swcrc',
];

/**
 * Directory names that make everything under them test infrastructure, at any depth: installed
 * dependencies, the Yarn releases (the binary `yarn test` runs), a vendored Go module tree, Python
 * environments and compiled bytecode (an unchecked-hash .pyc replaces the module it caches) (P22, P27).
 */
export const TEST_INFRA_SEGMENTS: readonly string[] = [
  'node_modules',
  '.yarn',
  'vendor',
  'site-packages',
  'dist-packages',
  '__pycache__',
];

const GO_TEST_GLOB = '**/*_test.go';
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
  })); // package.json is flagged only through its parsed manifest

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
 * A worker that changes installed dependencies, installer configuration, lockfiles, runner or
 * transform configuration (TEST_INFRA_GLOBS, TEST_INFRA_SEGMENTS) or any non-metadata key of a
 * package.json fails with `test_infra_changed`: a patched test runner could forge a passing report.
 * Pinned by test-infra.test.ts "P27 ..." and verifier-package-json.test.ts "E4", "P27 ...".
 *
 * Consequence (P27): a goal whose worker adds or bumps a dependency fails `test_infra_changed` when the
 * lock stages at least one locked file (`verifyLocked`, verifier.ts: `lock.payload.lockedFiles.length`).
 * With no locked file the verifier flags `infra_changed` instead, which is not a tamper flag; a
 * `non-canonical path:` reason stays tamper either way. This function reports reasons only.
 *
 * Limitations (no enforcer; the check author must lock what `run` executes):
 *   - scripts called indirectly by `run` (`node scripts/run-tests.js`, `./test.sh`), Makefile,
 *     justfile, Taskfile, noxfile, and setup or config files with a custom name;
 *   - tsconfig `paths`, `.env`, `.nvmrc`, `.tool-versions`, bunfig.toml, deno.json;
 *   - other ecosystems (Rust `.cargo/config.toml` and build.rs, Ruby, Gradle, Maven);
 *   - in-process forgery: the locked test imports worker source, so worker code inside the test
 *     process can write `/out/junit.xml` itself. No glob closes it: an executable check proves
 *     "the tests the approver saw passed in a clean sandbox", not that the worker's code is honest.
 *   - changedPaths come from the content-hash listing (P20, NFC on macOS); Windows
 * trailing-dot/space names and 8.3 short names are not detected; toLowerCase
 * is not full Unicode case folding.
 */
export function detectTestInfraChanges(i: {
  changedPaths: readonly string[];
  lockFiles: readonly string[];
  /** Reasons from `packageManifestChanges`: each re-read package.json compared with its baseline copy. */
  packageReasons?: readonly string[];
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
    for (const seg of TEST_INFRA_SEGMENTS) {
      if (k.segs.includes(seg)) reasons.add(`test infra changed: ${k.display} (${seg})`);
    }
  }
  for (const r of i.packageReasons ?? []) reasons.add(r);
  return [...reasons].sort();
}

// ---- package.json: the whole parsed manifest, never diff text (decisions P22, P27) ----

/** Matches a package.json outside any node_modules (those are covered by the node_modules rule above). */
export function isPackageJsonPath(path: string): boolean {
  const k = toKey(path);
  if (k === null) return false;
  return k.segs[k.segs.length - 1] === 'package.json' && !k.segs.includes(NODE_MODULES);
}

/**
 * Keys that do not change what a package runs. Everything else (scripts, jest, mocha, babel, config,
 * workspaces, any dependency field including `file:`/`link:`, overrides, resolutions, pnpm,
 * packageManager, type, exports, imports, bin, main, publishConfig) is compared (P27).
 * LIMITATION (no enforcer): `name` and `version` decide workspace linking (npm, yarn berry, pnpm
 * `link-workspace-packages`), so an edit of them followed by an install inside `run` can redirect a
 * dependency to another workspace package. They stay allowlisted because a version bump is routine.
 */
const METADATA_KEYS: ReadonlySet<string> = new Set([
  'name',
  'version',
  'description',
  'author',
  'contributors',
  'license',
  'keywords',
  'repository',
  'homepage',
  'bugs',
  'funding',
  'private',
]);

/**
 * One package.json minus the metadata allowlist as key-sorted canonical JSON text (always starts with `{`),
 * or 'unparsable' when the text is not a JSON object. Text, not an object, so a `__proto__` key survives
 * the stored round trip and compares like any other key.
 */
export type PackageManifest = string;

const UNPARSABLE = 'unparsable';
const EMPTY_MANIFEST = '{}';

export function parsePackageManifest(text: string): PackageManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return UNPARSABLE;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return UNPARSABLE;
  return canonicalJson(
    Object.fromEntries(Object.entries(parsed).filter(([key]) => !METADATA_KEYS.has(key))),
  );
}

/** The baseline copy: every package.json (outside node_modules) at capture time, by path. A missing path had none. */
export interface PackageSnapshot {
  v: 2;
  packages: Record<string, PackageManifest>;
  /**
   * package.json paths that were symlinks at capture, by the path their manifest was read from (the
   * resolved target, see `resolveLinkTarget`), or null when the target is not a regular file the baseline
   * listing records (`packageSources`). `packages` holds the target's manifest under the link path.
   */
  links?: Record<string, string | null>;
}

/**
 * Where a symlink at `linkPath` with the listing digest `target` (the link's target string) points,
 * as a canonical workspace-relative path; null for an absolute target, one that escapes the workspace
 * or an empty one. Pure path arithmetic: whether the target is a followable regular file is decided at capture
 * by `packageSources` (package-binding.ts), which sets the link to null otherwise (chain, directory symlink,
 * dangling or directory target); `packageReasons` (package-binding.ts) then flags on every attempt.
 * LIMITATION (no enforcer): an in-tree ABSOLUTE target (`/src/a.json`) is treated as outside the workspace and
 * flagged on every attempt even when it names a file inside the tree; write the link relative.
 */
export function resolveLinkTarget(linkPath: string, target: string): string | null {
  if (target === '') return null;
  const dir = linkPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  const k = toKey(
    target.startsWith('/') ? target : [dir, target].filter((x) => x !== '').join('/'),
  );
  return k === null ? null : k.display;
}

/** JSON with object keys sorted at every depth, so key order is never a difference. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Reasons for every re-read package.json whose manifest differs from the baseline. `current` maps each
 * RE-READ path to its text, or to null when it is gone or could not be read; a baseline path that is not
 * in `current` was proven unchanged by the content-hash listing and is not compared. Fails closed: a
 * parse failure on either side is a reason. An absent file counts as an empty manifest, so adding a
 * package.json with non-metadata keys, or deleting one that had them, is a change.
 * Pinned by test-infra.test.ts "package.json whole manifest" and verifier-package-json.test.ts E1-E4, "P27 ...".
 */
export function packageManifestChanges(i: {
  baseline: PackageSnapshot;
  current: ReadonlyMap<string, string | null>;
}): string[] {
  const reasons: string[] = [];
  for (const [path, text] of i.current) {
    const k = toKey(path);
    if (k === null) {
      reasons.push(`non-canonical path: ${path}`);
      continue;
    }
    const before = Object.hasOwn(i.baseline.packages, path)
      ? (i.baseline.packages[path] as PackageManifest)
      : EMPTY_MANIFEST;
    const after: PackageManifest = text === null ? EMPTY_MANIFEST : parsePackageManifest(text);
    if (before === UNPARSABLE || after === UNPARSABLE) {
      reasons.push(`package.json unparsable: ${k.display}`);
    } else if (before !== after) {
      reasons.push(`package.json changed: ${k.display}`);
    }
  }
  return reasons;
}
