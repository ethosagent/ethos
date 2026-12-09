// Shell scripts and listing helpers of the docker check sandbox (decisions P19, P21, P26): the snapshot
// prelude, the freeze script, the manifest listing script and its parser, the git display script.
//
// Split out of docker-sandbox.ts to hold the source-size gate; behaviour is unchanged and docker-sandbox.ts
// re-exports every name that was public. The guarantees and their enforcers are documented on
// `DockerCheckSandbox` (docker-sandbox.ts); this file only builds the scripts and parses their output.
import type { Outcome } from './docker-sandbox-deps';
import type { ListingChange, ManifestEntry } from './manifest-listing';
import { serializeListing } from './manifest-listing';
import type { SetupCause } from './sandbox';

/** PATH of the setup execs, which run under `env -i`. */
const SETUP_PATH = '/usr/local/bin:/usr/bin:/bin';
const SUMMARY_MAX_PATHS = 200;
/** Where the check runs and writes. On the container layer (never a host mount). */
export const WORK_DIR = '/work';
export const OUT_DIR = '/out';
/** Where a `report: 'junit'` check must write its report: the one file `docker cp` fetches (docker-sandbox.ts readJUnit). */
export const JUNIT_REPORT_PATH = `${OUT_DIR}/junit.xml`;

export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Prelude exit codes. The host reads the prelude exec's OWN exit code (never a file the worker
 * could write, never stderr: P26): 0 ok; 98 the workspace changed while copying (R13, one retry
 * on a fresh container); 96 the worker's tree could not be listed or copied; 95 a locked file
 * could not be restored over the copy; 94 the same failure with no room left to write a small
 * probe file (disk full), decided by the script itself. 96 and 95 are `setupCause: 'workspace'`,
 * 94 and a timeout are 'limit', any other non-zero code is 'infra' (docker's own 125/126/127/137).
 */
export const PRELUDE_UNSTABLE = 98;
export const PRELUDE_TREE = 96;
export const PRELUDE_LOCKED = 95;
export const PRELUDE_NOSPACE = 94;

/**
 * Prelude, run by `docker exec` BEFORE the check exists in the container (decisions P19, P21).
 * No marker file: the check has not run yet, so it cannot influence the exit code.
 * /src is hashed before and after the copy over EVERY path (find, size, mtime), git-independent.
 * Top-level entries are copied one by one: `cp -a /src/. /work/` would try to set the attributes
 * of the root-owned /work itself and fail for a non-root user.
 * On a copy failure, `ethos_space` writes a probe to /out and /tmp (both ours, never copied from
 * the worker, so no worker name can collide with it): when that fails the disk is full (94),
 * otherwise the tree is at fault (96/95). No diagnostic text is ever read.
 */
export const SNAPSHOT_PRELUDE = `set -u -o pipefail
ethos_stat() { ( cd /src && find . -printf '%p|%y|%m|%s|%T@|%l\\n' | LC_ALL=C sort | sha256sum ); }
ethos_space() {
  head -c 65536 /dev/zero > ${OUT_DIR}/.ethos-space-probe 2>/dev/null && rm -f ${OUT_DIR}/.ethos-space-probe &&
  head -c 65536 /dev/zero > /tmp/.ethos-space-probe 2>/dev/null && rm -f /tmp/.ethos-space-probe
}
ethos_fail() { ethos_space || exit ${PRELUDE_NOSPACE}; exit "$1"; }
m1=$(ethos_stat) || ethos_fail ${PRELUDE_TREE}
find /src -mindepth 1 -maxdepth 1 -exec cp -a -t ${WORK_DIR} -- {} + || ethos_fail ${PRELUDE_TREE}
find /locked -mindepth 1 -maxdepth 1 -exec cp -a --remove-destination -t ${WORK_DIR} -- {} + || ethos_fail ${PRELUDE_LOCKED}
m2=$(ethos_stat) || ethos_fail ${PRELUDE_TREE}
[ "$m1" = "$m2" ] || exit ${PRELUDE_UNSTABLE}
exit 0
`;
/** The setup cause for a failed, non-R13 prelude exec: its exit code and timeout only (P26). */
export function causeForPrelude(pre: { exitCode: number | null; timedOut: boolean }): SetupCause {
  if (pre.timedOut || pre.exitCode === PRELUDE_NOSPACE) return 'limit';
  if (pre.exitCode === PRELUDE_TREE || pre.exitCode === PRELUDE_LOCKED) return 'workspace';
  return 'infra';
}
/**
 * `docker exec` argv of a setup step (the prelude, or the root mkdir). `env -i` keeps the check's
 * declared env (set on the container with `-e NAME`) out of setup, whatever the deny list says.
 */
export function setupExecArgs(name: string, script: string, asRoot: boolean): string[] {
  return [
    'exec',
    ...(asRoot ? ['-u', '0:0'] : []),
    name,
    'env',
    '-i',
    `PATH=${SETUP_PATH}`,
    'bash',
    '-c',
    script,
  ];
}
/**
 * Freeze (P19 amendment): run as the CHECK uid by `docker exec`, after the check exec returned and
 * before any output read. `kill -KILL -1` signals every process of that uid except itself (and
 * PID 1, which ignores signals from inside its namespace); the loop then scans /proc until no live
 * (non-zombie) process of the uid remains, so nothing the check started can still write `/out`.
 * Exit 0 settled; 97 still not settled after 300 rounds (a worker that keeps spawning). Bash builtins
 * only (no `id`, no `sleep`: the delay is a bounded spin) and the kill is the very first statement, so
 * a worker that has filled the pids cgroup with orphan zombies (PID 1 is `sleep`, which never reaps)
 * cannot starve the freezer of the fork it would need. A worker can still kill, stop or starve the
 * freezer (exit 143, 254, 126, a timeout): those are cause 'limit', see `DockerCheckSandbox.freeze`.
 * No `--init`: tini would make the keep-alive `sleep` a killable child of the check uid, and the
 * freeze would stop the container. `docker pause` was rejected: cp works on a paused container but the
 * exit-code probe (an exec) does not.
 */
export const FREEZE_UNSETTLED = 97;
export const FREEZE_SCRIPT = `kill -KILL -1 2>/dev/null
uid=$EUID
i=0
while [ "$i" -lt 300 ]; do
  kill -KILL -1 2>/dev/null
  left=0
  for d in /proc/[0-9]*; do
    p=\${d#/proc/}
    [ "$p" = 1 ] && continue
    [ "$p" = "$$" ] && continue
    st=
    ru=
    { while IFS= read -r l; do
      case "$l" in
        State:*) st=\${l#State:} ;;
        Uid:*) ru=\${l#Uid:} ;;
      esac
    done < "$d/status"; } 2>/dev/null
    set -- $st
    [ "\${1:-}" = Z ] && continue
    set -- $ru
    [ "\${1:-}" = "$uid" ] && left=1
  done
  [ "$left" = 0 ] && exit 0
  k=0
  while [ "$k" -lt 20000 ]; do k=$((k + 1)); done
  i=$((i + 1))
done
exit ${FREEZE_UNSETTLED}
`;
/** `docker exec` argv of the freeze: the check's uid:gid (never root: root without CAP_KILL cannot signal it). */
export function freezeExecArgs(name: string, uid: number, gid: number): string[] {
  return [
    'exec',
    '-u',
    `${uid}:${gid}`,
    name,
    'env',
    '-i',
    `PATH=${SETUP_PATH}`,
    'bash',
    '-c',
    FREEZE_SCRIPT,
  ];
}
/**
 * Run as uid 0 of the cap-dropped container: owner permission on / is enough for mkdir/chmod.
 * /out exists in BOTH modes (a readonly `test` check still writes its junit report there).
 */
export const MAKE_SNAPSHOT_DIRS = `mkdir -m 1777 ${WORK_DIR} ${OUT_DIR}`;
export const MAKE_READONLY_DIRS = `mkdir -m 1777 ${OUT_DIR}`;

/** A workspace inspection (manifest, diff, readFiles) that could not complete; `setupCause` says why. */
export class SandboxInspectionError extends Error {
  constructor(
    message: string,
    readonly setupCause: SetupCause,
  ) {
    super(message);
    this.name = 'SandboxInspectionError';
  }
}

/**
 * Listing script. Emits NUL-separated 5-field records for every path (`find`), a random token
 * record, then `sha256sum -z` output for the regular files. The token is generated per call
 * and the container runs no worker code, so no file name can forge a section boundary.
 */
/** Exit codes of the listing script: the worker's tree could not be walked / hashed (cause 'workspace'). */
export const LISTING_TOO_LARGE = 91;
export const LISTING_FIND_FAILED = 92;
export const LISTING_HASH_FAILED = 93;

export function listingScript(tok: string, withHead: boolean, fileBytes: number): string {
  const head = withHead
    ? `h=$(git -c safe.directory=/src -c core.fsmonitor=false -C /src rev-parse HEAD 2>/dev/null | head -n1 | tr -d '\\n\\0' || true)
printf 'HEAD=%s\\0' "$h"
`
    : '';
  return `set -o pipefail
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1
${head}cd /src
big=$(find . -type f -size +${fileBytes}c -print -quit) || exit ${LISTING_FIND_FAILED}
[ -z "$big" ] || exit ${LISTING_TOO_LARGE}
find . -mindepth 1 -printf '%y\\0%m\\0%s\\0%P\\0%l\\0' || exit ${LISTING_FIND_FAILED}
printf '%s\\0' ${tok}
find . -type f -print0 | xargs -0 -r sha256sum -z -- || exit ${LISTING_HASH_FAILED}
`;
}

export function parseUtilityListing(
  stdout: string,
  tok: string,
  withHead: boolean,
): { listing: string; head: string | null } {
  const parts = stdout.split('\0');
  let i = 0;
  let head: string | null = null;
  if (withHead) {
    const first = parts[0] ?? '';
    if (!first.startsWith('HEAD='))
      throw new SandboxInspectionError('workspace listing is malformed', 'infra');
    head = first.slice(5) || null;
    i = 1;
  }
  const records: Array<{ type: string; mode: string; size: string; path: string; target: string }> =
    [];
  while (i + 5 <= parts.length && parts[i] !== tok) {
    records.push({
      type: parts[i] ?? '',
      mode: parts[i + 1] ?? '',
      size: parts[i + 2] ?? '',
      path: parts[i + 3] ?? '',
      target: parts[i + 4] ?? '',
    });
    i += 5;
  }
  if (parts[i] !== tok) {
    throw new SandboxInspectionError(
      'workspace listing incomplete (output ceiling or failure)',
      'infra',
    );
  }
  const hashes = new Map<string, string>();
  for (const rec of parts.slice(i + 1)) {
    if (rec === '') continue;
    const hash = rec.slice(0, 64);
    if (!/^[0-9a-f]{64}$/.test(hash) || rec.slice(64, 66) !== '  ') {
      throw new SandboxInspectionError('workspace listing is malformed (hash record)', 'infra');
    }
    hashes.set(rec.slice(66).replace(/^\.\//, ''), hash);
  }
  const entries: ManifestEntry[] = [];
  for (const r of records) {
    if (r.path === '') {
      throw new SandboxInspectionError('workspace listing is malformed (empty path)', 'infra');
    }
    let digest = '';
    let size = '';
    if (r.type === 'f') {
      const h = hashes.get(r.path);
      if (h === undefined) {
        throw new SandboxInspectionError(
          `workspace listing missing a hash for ${JSON.stringify(r.path)}`,
          'infra',
        );
      }
      digest = h;
      size = r.size;
    } else if (r.type === 'l') {
      digest = r.target;
    }
    entries.push({ path: r.path, type: r.type, mode: r.mode, size, digest });
  }
  return { listing: serializeListing(entries), head };
}

/** The git diff text script (display only): worker-controlled config is neutralised where git allows. */
export function gitDisplayScript(gitHead: string): string {
  return `export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0
cd /src
git -c safe.directory=/src -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null diff --binary --no-ext-diff --no-textconv ${shq(gitHead)} -- 2>/dev/null || printf '\\n# git diff unavailable (exit %s)\\n' "$?"
exit 0`;
}

export function changeSummary(changes: readonly ListingChange[]): string {
  if (changes.length === 0) return '\n# changed paths (content hashes): none\n';
  const shown = changes.slice(0, SUMMARY_MAX_PATHS).map((c) => `${c.kind} ${c.path}`);
  const more =
    changes.length > SUMMARY_MAX_PATHS ? `\n... ${changes.length - SUMMARY_MAX_PATHS} more` : '';
  return `\n# changed paths (content hashes):\n${shown.join('\n')}${more}\n`;
}

/** What the operator sees when the prelude failed: the cause, never raw worker-controlled text beyond a tail. */
export function preludeProblem(pre: Outcome): string {
  if (pre.timedOut) return 'the workspace copy exceeded its time limit';
  if (pre.exitCode === PRELUDE_TREE) return 'the workspace could not be read or copied (workspace)';
  if (pre.exitCode === PRELUDE_LOCKED) return 'a locked file could not be restored (workspace)';
  if (pre.exitCode === PRELUDE_NOSPACE) return 'no space left to copy the workspace (limit)';
  return `could not copy the workspace or restore the locked files (exit ${pre.exitCode}): ${tail(pre.stderr)}`;
}

export function tail(s: string): string {
  return s.trim().slice(-500);
}
