import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type GitBundleOf, isPlainBranchName } from '@ethosagent/tools-missions';
import type { MissionBoxes } from './mission-act-wiring';
import {
  inBox,
  MISSION_GIT_DIR,
  MISSION_REPO_DIR,
  REPO_BOX_TIMEOUT_MS,
} from './mission-docker-host';
import type { HostGit } from './mission-host-git';
import { MISSION_MARKER } from './mission-workspace-folder';

/**
 * Moving git history between a mission's box and the host, as a base64 git bundle over the sandbox
 * exec's stdin/stdout (docs: mission-guarantees-repo.md, G-MSN-GITREPO). The box has no path to the
 * mission repo, so this is the only way a branch gets out (`createBundleTransfer`, for `git_push`)
 * and the only way the repo's history gets in (`seedGoalWorkspace`).
 * Guarantees and their enforcers (mission-git-host-e2e.test.ts, mission-seed.test.ts):
 * - "A pushed branch is exactly the recorded sha": the staged bundle tip must equal the sha the ledger
 *   recorded, else `bundle_mismatch` ("a box that swaps the branch ... bundle_mismatch").
 * - "A bundle is capped at 64 MB": `MAX_BUNDLE_BYTES` in the box (`bundle_too_large`), on the host
 *   while reading (`maxStdoutBytes` of `inBox` aborts the exec; mission-box-cap.test.ts) and again
 *   after decoding.
 * - "Objects from the box are fsck'd before they reach a ref": `-c transfer.fsckObjects=true fetch`.
 * - "A seed failure is fail-closed": `mission_seed_failed`, the workspace is not run in.
 * - "The seed never deletes a file in the owner's folder and never fails an item for a non-empty folder":
 *   the base is (c) an earlier goal's checked, unlanded commit, else (b) the remote main, else (a) the
 *   folder itself committed; a folder that differs from the chosen base (d) removes only the git dir and
 *   answers `seed_folder_diverged: <up to 5 paths>`, which goal-ended requeues (never a failed item)
 *   (`MOUNTED_CLONE_SCRIPT`, `FOLDER_BASE_SCRIPT` in `seedGoalWorkspace`; mission-seed.test.ts, cases
 *   (a) to (d), each asserting no folder file is deleted).
 * - "A goal box starts on `mission/<goalId>`": `seedGoalWorkspace` (`onGoalBranch`); mission-seed.test.ts and
 *   mission-verify-merge-e2e.test.ts ("a box commit on the seeded mission/<goalId> branch ... lands").
 * Limitation: the staging repo is never garbage-collected (one per mission, under the state dir).
 */

const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
/** The base64 of a full bundle plus slack: the host stops reading (and aborts the exec) past it. */
const MAX_BUNDLE_STDOUT_BYTES = Math.ceil((MAX_BUNDLE_BYTES * 4) / 3) + 4096;
const TOO_LARGE_EXIT = 3;

const BUNDLE_SCRIPT =
  'set -e; f=$(mktemp /tmp/ethos-push.XXXXXX); trap \'rm -f "$f"\' EXIT; ' +
  'git bundle create "$f" "refs/heads/$1" >&2; ' +
  `[ "$(wc -c < "$f")" -le ${MAX_BUNDLE_BYTES} ] || exit ${TOO_LARGE_EXIT}; base64 < "$f"`;

/** The seed scripts' shared head: the base64 bundle on stdin is decoded to a temp file `$f`. */
const BUNDLE_TO_FILE =
  'set -e; f=$(mktemp /tmp/ethos-seed.XXXXXX); trap \'rm -f "$f"\' EXIT; base64 -d > "$f"; ';

const CLONE_SCRIPT = `${BUNDLE_TO_FILE}git clone -q -b main "$f" "$1"; git -C "$1" remote remove origin`;

/**
 * G-MSN-WSFOLDER, a mounted folder: the repo is made by `git init` in the folder with the container's
 * `GIT_DIR`/`GIT_WORK_TREE` (git dir outside the mount), the bundle is fetched and the tree reset to it, so
 * no `.git` lands in the host folder (`git clone` would need `--separate-git-dir`, which writes a `.git` file
 * there). `$1` is the marker file name: it is excluded from git so `git add -A` never commits it.
 * Pinned by mission-seed.test.ts ("with a mounted workspace folder").
 */
const MOUNTED_PROBE_YES = 'mounted';
const MOUNTED_PROBE_SCRIPT = `if test -n "$GIT_DIR"; then echo ${MOUNTED_PROBE_YES}; fi`;
/**
 * The owner's folder is NEVER wiped (no `git clean`, no delete of a folder file). Every box over the same
 * folder shares it, and files in it that the seed does not account for are live work or the owner's own:
 * - empty remote and no earlier work: the folder is committed as the base (`FOLDER_BASE_SCRIPT`);
 * - a base commit (remote main, or an earlier goal's checked commit): the index is set to it WITHOUT touching
 *   the folder (`reset --mixed`), and only a folder that then shows no change is kept; anything else exits
 *   `FOLDER_DIVERGED_EXIT` after printing up to five paths.
 * On that exit the half-made git dir (`$d`, outside the folder, the mission's own scratch) is removed so
 * a retry does not see a seeded repo. An empty folder takes the base with `reset --hard`.
 * Pinned by mission-seed.test.ts ("(d) ... nothing is deleted").
 */
const FOLDER_DIVERGED_EXIT = 7;
/** Strand passes a seed makes: a pass that moved a `.gitignore` can reveal files it ignored (`seedGoalWorkspace`). */
const STRAND_PASSES = 3;
/** A commit of the folder's own files was not made because nothing was staged (all ignored): the README commit follows. */
const NOTHING_STAGED_EXIT = 9;
const MAX_DIVERGED_PATHS = 5;
const FOLDER_HAS_CONTENT =
  'test -n "$(find . -mindepth 1 -maxdepth 1 ! -name "$1" ! -name .git -print -quit)"';
// `$d` is the git dir (the mounted `GIT_DIR`, else `.git`): the mission's own scratch, never a folder file.
const FOLDER_REFUSE = `rm -rf "\${d:?}"; exit ${FOLDER_DIVERGED_EXIT}`;
const FOLDER_DIVERGED = `printf '%s\\n' "$s" | head -n ${MAX_DIVERGED_PATHS} | cut -c4-; ${FOLDER_REFUSE}`;
/**
 * Secrets and dependency trees the seed never commits: `git add -A` on the owner's folder would otherwise put a
 * `.env` or a key in history that the first land pushes. Written with the marker to the git dir's `info/exclude`,
 * which every git command of the mounted repo reads, so (a)'s `git add -A` and (b)/(c)'s `git status` agree. The
 * files stay in the folder; `EXCLUDED_SCRIPT` lists the ones that exist so the owner sees them. Pinned by
 * mission-seed.test.ts ("keeps .env, keys and node_modules out of the base commit").
 */
const DEFAULT_EXCLUDES = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa*',
  'id_ed25519*',
  '.npmrc',
  '.aws/',
  '.ssh/',
  'node_modules/',
];
const MOUNTED_INIT_HEAD = `set -e; git init -q -b main; d=$(git rev-parse --absolute-git-dir); mkdir -p "$d/info"; printf '%s\\n' "$1" ${DEFAULT_EXCLUDES.map((p) => `'${p}'`).join(' ')} >> "$d/info/exclude"; `;
/** `$1` marker: the untracked paths the default excludes kept out of the repo (directories collapsed), at most 20. */
const EXCLUDED_SCRIPT =
  'd=$(git rev-parse --absolute-git-dir); git -c core.quotePath=false ls-files -o -i --exclude-from="$d/info/exclude" --directory | grep -vxF "$1" | head -n 20; true';
const MAX_EXCLUDED_PATHS = 20;
/** (a) The init only: a folder with files is never a refusal, `FOLDER_BASE_SCRIPT` commits it. */
const MOUNTED_INIT_SCRIPT = MOUNTED_INIT_HEAD;
/** (a) `$1` marker, `$2` the commit message: stage the folder (`.gitignore` applies) and commit it; exit 9 when nothing was staged. */
const FOLDER_BASE_SCRIPT = `set -e; if ${FOLDER_HAS_CONTENT}; then git add -A; if ! git diff --cached --quiet; then git commit -q -m "$2"; exit 0; fi; fi; exit ${NOTHING_STAGED_EXIT}`;
/**
 * (b) and (c): `$1` marker, `$2` the ref the bundle on stdin carries (the remote's main, or an earlier goal's
 * `refs/checked/<goal>`). The folder must already EQUAL that commit; anything else prints up to five paths and exits 7.
 */
const MOUNTED_CLONE_SCRIPT =
  BUNDLE_TO_FILE +
  `${MOUNTED_INIT_HEAD}git fetch -q "$f" "$2"; ` +
  `if ${FOLDER_HAS_CONTENT}; then git reset -q --mixed FETCH_HEAD; ` +
  // `$4` `restore` (finding 13, after a failed goal's leftovers were moved out): tracked files missing from the
  // folder are written back from the base, never over an existing file (`ls-files -d` lists only missing ones).
  `if [ "$4" = restore ]; then git ls-files -d -z | git checkout-index -q -f -z --stdin; fi; ` +
  // A `git status` that FAILS is a refusal, never a clean folder: `[ -n "$(git status ...)" ]` would read its
  // empty output as "no change". Pinned by mission-seed.test.ts ("a failing `git status` ... refuses").
  `s=$(git status --porcelain --untracked-files=all) || { ${FOLDER_REFUSE}; }; ` +
  // `$4` `list` (and `restore`, which lists again): every changed path, NUL-separated with its status, for
  // `strandLeftovers` (not just five).
  `if [ -n "$s" ] && [ "$4" != "" ]; then git status --porcelain -z --untracked-files=all; ${FOLDER_REFUSE}; fi; ` +
  `if [ -n "$s" ]; then ${FOLDER_DIVERGED}; fi; ` +
  // An empty-looking folder is populated with `checkout`, never `reset --hard`: it refuses to overwrite an untracked
  // file that appeared after the emptiness check. Pinned by mission-seed.test.ts ("never overwrites an untracked file").
  'else git checkout -q -b main FETCH_HEAD; fi';

/** `$1` is the repo dir, `$2` the mission id: both reach `printf` as arguments, not as format text. */
const README_SCRIPT = 'printf \'# %s\\n\\nCreated by an Ethos mission.\\n\' "$2" > "$1/README.md"';

interface TransferDeps {
  host: HostGit;
  boxes: Pick<MissionBoxes, 'managerFor'>;
  stagingDirOf(missionId: string): string;
}

/**
 * The `GitBundleOf` of `git_push`: bundles `refs/heads/<branch>` in the calling session's box, decodes
 * it into a file under the mission's state dir, fetches it into the host staging repo with fsck, and
 * answers the staging repo only when the fetched tip is `sha`. The remote is never named here.
 */
export function createBundleTransfer(d: TransferDeps): GitBundleOf {
  return async ({ missionId, workspaceKey, branch, sha }) => {
    const staging = d.stagingDirOf(missionId);
    const file = join(dirname(staging), 'incoming', `${randomUUID()}.bundle`);
    const fail = (code: string) => ({ ok: false, code }) as const;
    try {
      const boxed = await inBox(d.boxes, ['sh', '-c', BUNDLE_SCRIPT, 'sh', branch], {
        missionId,
        key: workspaceKey,
        cwd: MISSION_REPO_DIR,
        timeoutMs: REPO_BOX_TIMEOUT_MS,
        maxStdoutBytes: MAX_BUNDLE_STDOUT_BYTES,
      });
      if (boxed.overCap === true || boxed.code === TOO_LARGE_EXIT) return fail('bundle_too_large');
      if (boxed.code === 126) return fail('box_unavailable');
      if (boxed.code !== 0) return fail('bundle_failed');
      const bytes = Buffer.from(boxed.stdout, 'base64');
      if (bytes.length === 0) return fail('bundle_failed');
      if (bytes.length > MAX_BUNDLE_BYTES) return fail('bundle_too_large');
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, bytes, { mode: 0o600 });
      const init = await d.host(missionId, ['--git-dir', staging, 'init', '--bare']);
      if (init.code !== 0) return fail('bundle_failed');
      const fetched = await d.host(missionId, [
        '--git-dir',
        staging,
        '-c',
        'transfer.fsckObjects=true',
        'fetch',
        file,
        `+refs/heads/${branch}:refs/incoming/${branch}`,
      ]);
      if (fetched.code !== 0) return fail('bundle_fetch_failed');
      const tip = await d.host(missionId, [
        '--git-dir',
        staging,
        'rev-parse',
        '--verify',
        `refs/incoming/${branch}^{commit}`,
      ]);
      return tip.code === 0 && tip.stdout.trim() === sha
        ? { ok: true, stagingDir: staging }
        : fail('bundle_mismatch');
    } catch {
      return fail('bundle_failed');
    } finally {
      rmSync(file, { force: true });
    }
  };
}

/** `git status --porcelain -z` output as `{ status, path }` entries (a rename's second, old path is skipped). */
function porcelainEntries(out: string): Array<{ status: string; path: string }> {
  const fields = out.split('\0');
  const entries: Array<{ status: string; path: string }> = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] ?? '';
    if (f.length < 4) continue;
    const status = f.slice(0, 2);
    entries.push({ status, path: f.slice(3) });
    if (status.includes('R') || status.includes('C')) i++;
  }
  return entries;
}

/** `excluded`: folder paths the default excludes (`DEFAULT_EXCLUDES`) kept out of the repo; absent when none exist. */
export type SeedResult = { ok: true; excluded?: string[] } | { ok: false; error: string };

/**
 * Makes `/workspace/repo` in the box `workspaceKey` a git repo for a native mission goal: a clone of
 * the remote's `main` (from a host bundle fed to the box on stdin) or `git init -b main` when the
 * remote has no main or the mission has no granted remote. A repo that is already there is left
 * alone; a mission with no box (the host provider) is skipped. Every failure is `mission_seed_failed`.
 */
export async function seedGoalWorkspace(
  d: TransferDeps & {
    remoteOf(missionId: string): Promise<string | undefined>;
    /**
     * The latest earlier-rank done code item of the mission whose checked commit (`verifiedSha`) is in
     * host staging, or undefined. The seed decides whether it is already on the remote default branch.
     */
    earlierWorkOf?(
      missionId: string,
      goalId: string,
    ): Promise<{ goalId: string; sha: string } | undefined>;
    /**
     * Finding 13 (`MissionWorkspaceMounts.strandLeftovers`): given every changed path of a diverged MOUNTED folder,
     * moves a failed goal's leftovers out (YOLO only); `null` keeps the refusal. Absent: the seed refuses as before.
     */
    strandLeftovers?(
      missionId: string,
      entries: ReadonlyArray<{ status: string; path: string }>,
    ): Promise<{ moved: number; dir: string } | null>;
  },
  o: { missionId: string; workspaceKey: string },
): Promise<SeedResult> {
  const failed = (why: string): SeedResult => ({ ok: false, error: `mission_seed_failed: ${why}` });
  const diverged = (paths: string): SeedResult => {
    const list = paths
      .split('\n')
      .map((p) => p.trim())
      .filter((p) => p !== '')
      .slice(0, MAX_DIVERGED_PATHS)
      .join(', ');
    return failed(`seed_folder_diverged: ${list === '' ? '(unreadable)' : list}`);
  };
  const { missionId } = o;
  let manager: Awaited<ReturnType<MissionBoxes['managerFor']>>;
  try {
    manager = await d.boxes.managerFor(missionId);
  } catch {
    return failed('box_unavailable');
  }
  if (manager === null) return { ok: true };
  const goalBranch = `mission/${o.workspaceKey.replace(/^goal:/, '')}`;
  if (!o.workspaceKey.startsWith('goal:') || !isPlainBranchName(goalBranch)) {
    return failed('branch_invalid');
  }
  // Review 6 L1: mounted is a fact about THIS box (the docker provider sets GIT_DIR in the container env
  // only when it mounts the owner's folder), not about the current charter, which may have changed since.
  const probe = await inBox(d.boxes, ['sh', '-c', MOUNTED_PROBE_SCRIPT], {
    missionId,
    key: o.workspaceKey,
    timeoutMs: REPO_BOX_TIMEOUT_MS,
  });
  // Fail closed: a `.git` made by a probe-less guess would land in the owner's mounted folder.
  if (probe.code !== 0) return failed('box_probe_failed');
  const mounted = probe.stdout.trim() === MOUNTED_PROBE_YES;
  // `inRepo`: run in the repo dir even when it is not a mount (the repo dir exists once the seed's init ran).
  const box = (argv: string[], stdin?: string, inRepo = false) =>
    inBox(d.boxes, argv, {
      missionId,
      key: o.workspaceKey,
      timeoutMs: REPO_BOX_TIMEOUT_MS,
      ...(stdin !== undefined ? { stdin } : {}),
      ...(mounted || inRepo ? { cwd: MISSION_REPO_DIR } : {}),
    });
  // A fresh repo has no identity, so `git commit` in the box would fail. Repo-local, as argv (the
  // id never reaches a shell: `inBox` quotes each element). Pinned by mission-seed.test.ts.
  const setIdentity = async (): Promise<boolean> => {
    const cfg = (k: string, v: string) => box(['git', '-C', MISSION_REPO_DIR, 'config', k, v]);
    const name = await cfg('user.name', `Ethos mission ${missionId}`);
    const mail =
      name.code === 0 ? await cfg('user.email', `mission-${missionId}@ethos.invalid`) : name;
    return mail.code === 0;
  };
  // The goal's own branch (G-MSN-VERIFY): created at the seed commit, so the coder's "commit on the current
  // branch" lands on `mission/<goalId>`, the branch the lander pushes (never `main`). Only a fresh seed gets one.
  const onGoalBranch = async (): Promise<boolean> =>
    (await box(['git', '-C', MISSION_REPO_DIR, 'checkout', '-q', '-b', goalBranch])).code === 0;
  // A fresh seed's result: ok, with the folder files the default excludes kept out of the repo (mounted only;
  // best effort, a failed listing is just no note), so the owner and the coder can see what was left alone.
  const seeded = async (): Promise<SeedResult> => {
    if (!mounted) return { ok: true };
    const listed = await box(['sh', '-c', EXCLUDED_SCRIPT, 'sh', MISSION_MARKER], undefined, true);
    const excluded =
      listed.code === 0
        ? listed.stdout
            .split('\n')
            .map((p) => p.trim())
            .filter((p) => p !== '')
            .slice(0, MAX_EXCLUDED_PATHS)
        : [];
    return excluded.length === 0 ? { ok: true } : { ok: true, excluded };
  };
  // Seeded means the git dir AND this goal's branch exist (one box call): a git dir alone may be a half-made
  // seed. Pinned by mission-seed.test.ts ("a git dir without the goal branch is seeded, not skipped").
  const present = await box([
    'sh',
    '-c',
    'test -d "$1" && git -C "$2" rev-parse --verify -q "refs/heads/$3" >/dev/null',
    'sh',
    mounted ? MISSION_GIT_DIR : `${MISSION_REPO_DIR}/.git`,
    MISSION_REPO_DIR,
    goalBranch,
  ]);
  if (present.code === 0) return { ok: true };
  // A seed that fails after its repo exists removes what it made, so a retry never meets a half-made one. A
  // mounted folder is never wiped: only the git dir (outside the folder) and, for an init, the README it wrote.
  // A non-mounted clone needed an empty dir, so everything in it is the clone's. Best effort; the seed already failed.
  const abandon = async (how: 'init' | 'clone'): Promise<void> => {
    const script = mounted
      ? `rm -rf "\${GIT_DIR:?}"${how === 'init' ? '; rm -f "$1/README.md"' : ''}`
      : how === 'init'
        ? 'rm -rf "$1/.git"'
        : 'find "$1" -mindepth 1 -delete';
    await box(['sh', '-c', script, 'sh', MISSION_REPO_DIR]);
  };

  const remote = await d.remoteOf(missionId);
  let mainSha = '';
  if (remote !== undefined) {
    const listed = await d.host(missionId, [
      '--git-dir',
      remote,
      'for-each-ref',
      '--format=%(objectname)',
      'refs/heads/main',
    ]);
    if (listed.code !== 0) return failed('remote_unreadable');
    mainSha = listed.stdout.trim();
  }
  // (c) Earlier work that is checked but not on the remote's default branch is the base: this goal builds on it.
  const earlier = await d.earlierWorkOf?.(missionId, goalBranch.slice('mission/'.length));
  let earlyBase: { goalId: string; sha: string } | undefined;
  if (earlier !== undefined) {
    const landed =
      mainSha !== '' &&
      remote !== undefined &&
      (
        await d.host(missionId, [
          '--git-dir',
          remote,
          'merge-base',
          '--is-ancestor',
          earlier.sha,
          mainSha,
        ])
      ).code === 0;
    if (!landed) earlyBase = earlier;
  }
  if (earlyBase === undefined && mainSha === '') {
    const init = mounted
      ? await box(['sh', '-c', MOUNTED_INIT_SCRIPT, 'sh', MISSION_MARKER])
      : await box(['git', 'init', '-q', '-b', 'main', MISSION_REPO_DIR]);
    if (init.code !== 0) return failed('init_failed');
    // From here the repo exists: any failure removes it (`abandon`) so a retry starts clean.
    const undo = async (why: string): Promise<SeedResult> => {
      await abandon('init');
      return failed(why);
    };
    if (!(await setIdentity())) return undo('identity_failed');
    // (a) A folder with files of its own is the base (what the owner already has), committed as it is.
    // Nothing is pushed: the first land creates main. All ignored or no files: the README commit below.
    const folder = await box(
      [
        'sh',
        '-c',
        FOLDER_BASE_SCRIPT,
        'sh',
        MISSION_MARKER,
        `mission ${missionId}: base from the workspace folder`,
      ],
      undefined,
      true,
    );
    if (folder.code === 0) return (await onGoalBranch()) ? seeded() : undo('branch_failed');
    if (folder.code !== NOTHING_STAGED_EXIT) return undo('initial_commit_failed');
    // An empty remote leaves an UNBORN HEAD; `autoLock`/`captureBaseline`/materialize need a commit
    // (H2), and `captureBaseline` refuses an empty tree, so the first commit holds a README.md. The
    // id is a positional argument of the script and of `git commit`, never part of a shell string.
    const wrote = await box(['sh', '-c', README_SCRIPT, 'sh', MISSION_REPO_DIR, missionId]);
    if (wrote.code !== 0) return undo('initial_commit_failed');
    const added = await box(['git', '-C', MISSION_REPO_DIR, 'add', '-f', 'README.md']);
    if (added.code !== 0) return undo('initial_commit_failed');
    const born = await box([
      'git',
      '-C',
      MISSION_REPO_DIR,
      'commit',
      '-q',
      '-m',
      `mission ${missionId}: start`,
    ]);
    if (born.code !== 0) return undo('initial_commit_failed');
    return (await onGoalBranch()) ? seeded() : undo('branch_failed');
  }
  if ((earlyBase === undefined && remote === undefined) || manager.capabilities.stdin !== true) {
    return failed('box_stdin');
  }
  // After the clone script took the base: the identity and the goal's branch, or the clone is undone.
  const finishClone = async (): Promise<SeedResult> => {
    if (!(await setIdentity())) {
      await abandon('clone');
      return failed('identity_failed');
    }
    if (await onGoalBranch()) return seeded();
    await abandon('clone');
    return failed('branch_failed');
  };
  const staging = d.stagingDirOf(missionId);
  const file = join(dirname(staging), `seed-${randomUUID()}.bundle`);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // (c) pins the earlier goal's checked commit as `refs/checked/<goal>` in host staging and bundles that
    // one ref; (b) bundles the remote's main. Either way the box gets objects only, never a path.
    const ref = earlyBase === undefined ? 'refs/heads/main' : `refs/checked/${earlyBase.goalId}`;
    const steps: string[][] = [];
    if (earlyBase !== undefined) {
      steps.push(
        ['--git-dir', staging, 'init', '--bare'],
        ['--git-dir', staging, 'update-ref', ref, earlyBase.sha],
        ['--git-dir', staging, 'bundle', 'create', file, ref],
      );
    } else if (remote !== undefined) {
      steps.push(['--git-dir', remote, 'bundle', 'create', file, ref]);
    }
    for (const argv of steps) {
      if ((await d.host(missionId, argv)).code !== 0) {
        return failed(earlyBase === undefined ? 'bundle_failed' : 'base_unavailable');
      }
    }
    const bytes = readFileSync(file);
    if (bytes.length > MAX_BUNDLE_BYTES) return failed('bundle_too_large');
    // A non-mounted repo dir may not exist yet: the earlier-work script makes it and enters it ($3).
    // Finding 13: a mounted folder with a `strandLeftovers` port lists every changed path (`$4` `list`), so a
    // failed goal's leftovers can be moved out and the seed run again (`restore`, which lists again, at most
    // `STRAND_PASSES` moves). Pinned by mission-seed-strand.test.ts.
    const strand = mounted ? d.strandLeftovers : undefined;
    const mountedRun = (mode: '' | 'list' | 'restore') =>
      inBox(d.boxes, ['sh', '-c', MOUNTED_CLONE_SCRIPT, 'sh', MISSION_MARKER, ref, '', mode], {
        missionId,
        key: o.workspaceKey,
        stdin: bytes.toString('base64'),
        timeoutMs: REPO_BOX_TIMEOUT_MS,
        cwd: MISSION_REPO_DIR,
      });
    if (strand !== undefined) {
      let listed = await mountedRun('list');
      // Moving the goal's own `.gitignore` (or a nested one) out shows the files it ignored, e.g. its junit report:
      // each pass restores the base and lists again, so those are moved too (live: `junit.xml` after `.gitignore`).
      for (let pass = 0; listed.code === FOLDER_DIVERGED_EXIT; pass++) {
        const entries = porcelainEntries(listed.stdout);
        const moved = pass < STRAND_PASSES ? await strand(missionId, entries) : null;
        if (moved === null) return diverged(entries.map((e) => e.path).join('\n'));
        listed = await mountedRun('restore');
      }
      if (listed.code !== 0) {
        await abandon('clone');
        return failed('clone_failed');
      }
      return finishClone();
    }
    const script = mounted
      ? ['sh', '-c', MOUNTED_CLONE_SCRIPT, 'sh', MISSION_MARKER, ref]
      : earlyBase !== undefined
        ? [
            'sh',
            '-c',
            `mkdir -p "$3"; cd "$3"; ${MOUNTED_CLONE_SCRIPT}`,
            'sh',
            MISSION_MARKER,
            ref,
            MISSION_REPO_DIR,
          ]
        : ['sh', '-c', CLONE_SCRIPT, 'sh', MISSION_REPO_DIR];
    const cloned = await inBox(d.boxes, script, {
      missionId,
      key: o.workspaceKey,
      stdin: bytes.toString('base64'),
      timeoutMs: REPO_BOX_TIMEOUT_MS,
      ...(mounted ? { cwd: MISSION_REPO_DIR } : {}),
    });
    if (cloned.code === FOLDER_DIVERGED_EXIT) return diverged(cloned.stdout);
    if (cloned.code !== 0) {
      // A mounted failure leaves only the git dir (outside the folder): remove it so a retry starts clean.
      if (mounted) await abandon('clone');
      return failed('clone_failed');
    }
    return await finishClone();
  } catch {
    return failed('bundle_failed');
  } finally {
    rmSync(file, { force: true });
  }
}
