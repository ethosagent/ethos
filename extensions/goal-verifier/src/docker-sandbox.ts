import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  attestationFromInspect,
  buildDockerArgs,
  ExecAbortedError,
  ExecTimeoutError,
  ForbiddenMountError,
  isForbiddenMount,
  scratchTmpfsFor,
  streamChild,
  withByteCeiling,
} from '@ethosagent/execution-docker';
import type { Logger, MountSpec, SandboxAttestation, Storage } from '@ethosagent/types';
import { sha256Hex } from './canonical';
import type { CheckRunPlan, CheckRunResult, CheckSandbox, WorkspaceManifest } from './sandbox';

/** Per-container stdout+stderr ceiling (decisions D1: captured bytes are capped at 1 MiB). */
const OUTPUT_CEILING = 1024 * 1024;
const JUNIT_MAX_BYTES = 1024 * 1024;
const DIFF_TEXT_CAP = 256 * 1024;
const UTILITY_TIMEOUT_MS = 120_000;
const MANIFEST_CEILING = 8 * 1024 * 1024;
const DIFF_CEILING = 16 * 1024 * 1024;
const READ_FILES_CEILING = 32 * 1024 * 1024;
const READ_FILE_MAX = 1024 * 1024;
const MAX_READ_PATHS = 100;
const PRELUDE_MARKER = '.ethos-prelude';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/;

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Sorted `path|size|mtime` listing of tracked and non-ignored files (git) or every file (no git).
 * GNU coreutils/findutils and sed -z are required in the image (debian, ubuntu, node images).
 * Errors (a tracked file deleted mid-listing) are swallowed on purpose: the before/after hash
 * comparison, not this function, decides stability.
 */
const LISTING_FN = `ethos_listing() { ( cd "$1" || exit 0
  if git -c safe.directory="$1" rev-parse --git-dir >/dev/null 2>&1; then
    git -c safe.directory="$1" -c core.fsmonitor=false ls-files -z --cached --others --exclude-standard
  else
    find . -type f -not -path './.git/*' -print0 | sed -z 's|^\\./||'
  fi | LC_ALL=C sort -z | xargs -0 -r stat -c '%n|%s|%y' 2>/dev/null ) || true; }`;

/**
 * Fixed prelude (decisions D5). Runs in a subshell with output discarded; a failure writes the
 * reason to /out/.ethos-prelude and exits 97 (setup) or 98 (workspace changed while copying).
 * The marker, not the exit code alone, is what run() trusts, so a check that itself exits 97
 * is not mistaken for a setup failure.
 */
const SNAPSHOT_PRELUDE = `(
  set -euo pipefail
  m1=$(ethos_listing /src | sha256sum)
  cp -a /src/. /work/ || exit 97
  cp -a --remove-destination /locked/. /work/ || exit 97
  m2=$(ethos_listing /src | sha256sum)
  [ "$m1" = "$m2" ] || exit 98
) >/dev/null 2>&1
rc=$?
if [ "$rc" -ne 0 ]; then
  if [ "$rc" -eq 98 ]; then printf unstable > /out/${PRELUDE_MARKER}; exit 98; fi
  printf setup > /out/${PRELUDE_MARKER}; exit 97
fi
cd /work
trap 'chmod -R u+rwX /work >/dev/null 2>&1 || true' EXIT
`;
const READONLY_PRELUDE = 'cd /src\n';

export function checkContainerName(
  plan: Pick<CheckRunPlan, 'goalId' | 'attemptN' | 'checkId'>,
): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '_');
  return `ethos-verify-${safe(plan.goalId).slice(0, 8)}-${plan.attemptN}-${safe(plan.checkId)}`;
}

function relPathProblem(p: string): string | null {
  if (p.length === 0) return 'empty path';
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0') || /^[A-Za-z]:/.test(p)) {
    return 'path must be repo-relative with forward slashes';
  }
  if (p.split('/').some((s) => s === '..' || s === ''))
    return 'path must not contain ".." or empty segments';
  return null;
}

function assertMountable(hostPath: string): void {
  if (!hostPath.startsWith('/') || /[:,\n\0]/.test(hostPath)) {
    throw new Error(`unsafe host path for a docker mount: ${JSON.stringify(hostPath)}`);
  }
  if (isForbiddenMount(hostPath)) throw new ForbiddenMountError(hostPath);
}

interface RunArgsInput {
  image: string;
  script: string;
  containerName: string;
  network: 'none' | 'bridge';
  mounts: MountSpec[];
  memoryMb: number;
  diskMb: number;
  uid: number;
  gid: number;
  /** Names only: the values travel through the docker CLI's own environment, never argv. */
  passEnv?: readonly string[];
}

function dockerRunArgs(i: RunArgsInput): string[] {
  for (const m of i.mounts) assertMountable(m.hostPath);
  const names = i.passEnv ?? [];
  for (const n of names) {
    if (!ENV_NAME_RE.test(n)) throw new Error(`invalid env name: ${JSON.stringify(n)}`);
  }
  const args = buildDockerArgs({
    image: i.image,
    cmd: i.script,
    containerName: i.containerName,
    memoryMb: i.memoryMb,
    ...(i.diskMb > 0 ? { diskMb: i.diskMb } : {}),
    networkMode: i.network,
    uid: i.uid,
    gid: i.gid,
    stdin: false,
    env: { HOME: '/home/sandbox' },
    mounts: i.mounts,
    tmpfs: scratchTmpfsFor(i.mounts),
  });
  // buildDockerArgs ends with `-- <image> bash -lc <cmd>`; splice the pass-through names before `--`.
  const sep = args.length - 5;
  if (args[sep] !== '--') throw new Error('unexpected docker args shape');
  const flags = names.flatMap((n) => ['-e', n]);
  return [...args.slice(0, sep), ...flags, ...args.slice(sep)];
}

/** Pure: the `docker run` argv for one check. Exported for the args tests. */
export function buildCheckArgs(i: {
  plan: CheckRunPlan;
  stagingDir: string;
  containerName: string;
  memoryMb: number;
  diskMb: number;
  uid: number;
  gid: number;
}): string[] {
  const { plan } = i;
  const snapshot = plan.workspace.mode === 'snapshot';
  if (!snapshot && plan.lockedFiles.length > 0) {
    throw new Error('locked files cannot be restored into a readonly workspace');
  }
  const mounts: MountSpec[] = [
    { hostPath: plan.workspace.hostPath, containerPath: '/src', mode: 'ro' },
  ];
  if (snapshot) {
    mounts.push(
      { hostPath: join(i.stagingDir, 'locked'), containerPath: '/locked', mode: 'ro' },
      { hostPath: join(i.stagingDir, 'work'), containerPath: '/work', mode: 'rw' },
    );
  }
  mounts.push({ hostPath: join(i.stagingDir, 'out'), containerPath: '/out', mode: 'rw' });
  const script = `${LISTING_FN}\n${snapshot ? SNAPSHOT_PRELUDE : READONLY_PRELUDE}${plan.run}`;
  return dockerRunArgs({
    image: plan.image,
    script,
    containerName: i.containerName,
    network: plan.network,
    mounts,
    memoryMb: i.memoryMb,
    diskMb: i.diskMb,
    uid: i.uid,
    gid: i.gid,
    passEnv: Object.keys(plan.env),
  });
}

interface Outcome {
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
  spawnError: string | null;
  attestation: SandboxAttestation | null;
}

export interface DockerCheckSandboxDeps {
  storage: Storage;
  stagingRoot: string;
  memoryMb: number;
  /** `--storage-opt size=` in MB; 0 omits it (daemon without quota support, as execution-docker probes). */
  diskMb: number;
  uid: number;
  gid: number;
  logger: Logger;
  /** Digest-pinned image for manifest/diff/readFiles (needs bash, GNU coreutils/findutils, sed; git optional). */
  image: string;
}

/**
 * Runs checks in fresh `--rm` containers built from execution-docker's own buildDockerArgs /
 * streamChild / withByteCeiling. The only process spawn in this package is `docker` (this file).
 *
 * Deviation from decisions D5: `/work` is a host staging directory mounted rw (disk-backed,
 * removed in `finally` through Storage), because a non-root user cannot create `/work` on the
 * container's root filesystem and a tmpfs would cap the repo size by RAM.
 *
 * Limits: /out and /work are host bind mounts that --storage-opt does not bound, so a check can
 * fill the host disk up to the timeout; secrets reach the container by `-e NAME` only, and
 * `docker inspect` on the host still shows them; a worker that controls the workspace's .git can
 * lie to git, which is why diff() also compares the manifest listing.
 */
export class DockerCheckSandbox implements CheckSandbox {
  constructor(private readonly deps: DockerCheckSandboxDeps) {}

  isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const c = spawn('docker', ['info'], { stdio: 'ignore' });
      c.on('close', (code) => resolve(code === 0));
      c.on('error', () => resolve(false));
    });
  }

  async run(plan: CheckRunPlan, signal: AbortSignal): Promise<CheckRunResult> {
    const t0 = Date.now();
    const name = checkContainerName(plan);
    const dir = this.stagingDir(plan);
    const fail = (stderr: string): CheckRunResult => ({
      exitCode: null,
      timedOut: false,
      setupFailed: true,
      stdout: '',
      stderr,
      stdoutTruncated: false,
      stderrTruncated: false,
      junit: null,
      durationMs: Date.now() - t0,
      attestation: null,
    });
    let args: string[];
    try {
      args = buildCheckArgs({
        plan,
        stagingDir: dir,
        containerName: name,
        memoryMb: this.deps.memoryMb,
        diskMb: this.deps.diskMb,
        uid: this.deps.uid,
        gid: this.deps.gid,
      });
    } catch (err) {
      return fail(errMsg(err));
    }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.stage(plan, dir);
        } catch (err) {
          return fail(`staging failed: ${errMsg(err)}`);
        }
        const o = await this.exec(
          args,
          name,
          plan.timeoutSec * 1000,
          signal,
          OUTPUT_CEILING,
          plan.env,
        );
        if (o.spawnError !== null) return fail(o.spawnError);
        if (o.exitCode === 125 && o.stderr.startsWith('docker:')) return fail(o.stderr.trim());
        const marker = await this.storage.read(join(dir, 'out', PRELUDE_MARKER));
        if (marker === 'unstable' && o.exitCode === 98) {
          if (attempt === 0) {
            await this.unstage(dir);
            continue;
          }
          return fail('workspace changed during verification');
        }
        if (marker === 'setup' && o.exitCode === 97) {
          return fail('setup failed: could not copy the workspace or restore the locked files');
        }
        return {
          exitCode: o.exitCode,
          timedOut: o.timedOut,
          setupFailed: false,
          stdout: o.stdout,
          stderr: o.stderr,
          stdoutTruncated: o.truncated,
          stderrTruncated: o.truncated,
          junit: plan.wantJUnit ? await this.readJUnit(dir) : null,
          durationMs: Date.now() - t0,
          attestation: o.attestation,
        };
      }
      return fail('workspace changed during verification');
    } finally {
      await this.unstage(dir);
    }
  }

  async manifest(workspaceHostPath: string, signal: AbortSignal): Promise<WorkspaceManifest> {
    const script = `${LISTING_FN}
printf 'HEAD=%s\\n' "$(git -c safe.directory=/src -C /src rev-parse HEAD 2>/dev/null || true)"
ethos_listing /src`;
    const o = await this.utility(workspaceHostPath, script, signal, MANIFEST_CEILING);
    const nl = o.stdout.indexOf('\n');
    const head = o.stdout.slice(0, Math.max(nl, 0)).replace(/^HEAD=/, '');
    const listing = nl < 0 ? '' : o.stdout.slice(nl + 1);
    return { sha256: sha256Hex(listing), gitHead: GIT_SHA_RE.test(head) ? head : null, listing };
  }

  async diff(
    i: { workspaceHostPath: string; gitHead: string | null; baselineManifest: string },
    signal: AbortSignal,
  ): Promise<{ text: string; changedPaths: string[]; truncated: boolean }> {
    if (i.gitHead !== null && !GIT_SHA_RE.test(i.gitHead)) throw new Error('invalid git head');
    const tok = `ETHOS-${randomBytes(12).toString('hex')}`;
    const script = `${LISTING_FN}
T=${tok}
H=${shq(i.gitHead ?? '')}
g() { git -c safe.directory=/src -c core.fsmonitor=false "$@"; }
cd /src
if [ -n "$H" ]; then
  if ! g cat-file -e "$H^{commit}" 2>/dev/null; then printf '\\n%s\\n' "$T:gitfail"; exit 0; fi
  printf '\\n%s\\n' "$T:names"
  g diff --name-only -z --no-ext-diff "$H" -- || true
  g ls-files -z --others --exclude-standard || true
fi
printf '\\n%s\\n' "$T:manifest"
ethos_listing /src
printf '\\n%s\\n' "$T:diff"
if [ -n "$H" ]; then g diff --binary --no-ext-diff --no-textconv "$H" -- || true; fi`;
    const o = await this.utility(i.workspaceHostPath, script, signal, DIFF_CEILING, true);
    const sections = splitSections(o.stdout, tok);
    if (sections.has('gitfail')) throw new Error('git baseline unavailable in the workspace');
    const manifestNow = sections.get('manifest');
    if (manifestNow === undefined) throw new Error('workspace listing exceeded the output ceiling');
    const paths = new Set<string>();
    const names = sections.get('names');
    if (names !== undefined) {
      for (const p of names.replace(/\n$/, '').split('\0')) if (p !== '') paths.add(p);
    }
    const byManifest = diffListings(i.baselineManifest, manifestNow);
    if (i.baselineManifest !== '') for (const l of byManifest) paths.add(l.path);
    const changedPaths = [...paths].sort();
    let text: string;
    if (i.gitHead !== null) {
      text = sections.get('diff') ?? '';
      const untracked = (names ?? '')
        .replace(/\n$/, '')
        .split('\0')
        .filter((p) => p !== '');
      if (untracked.length > 0)
        text += `\n# files listed by git (changed or untracked):\n${untracked.map((p) => `- ${p}`).join('\n')}\n`;
    } else {
      text = byManifest.map((l) => `${l.kind} ${l.path}`).join('\n');
    }
    const bytes = Buffer.from(text, 'utf-8');
    const over = bytes.byteLength > DIFF_TEXT_CAP;
    return {
      text: over ? bytes.subarray(0, DIFF_TEXT_CAP).toString('utf-8') : text,
      changedPaths,
      truncated: over || o.truncated,
    };
  }

  async readFiles(
    workspaceHostPath: string,
    paths: readonly string[],
    signal: AbortSignal,
  ): Promise<Array<{ path: string; content: string } | { path: string; error: string }>> {
    const results = new Map<
      string,
      { path: string; content: string } | { path: string; error: string }
    >();
    const ask: string[] = [];
    for (const p of paths) {
      const problem = relPathProblem(p);
      if (problem !== null) results.set(p, { path: p, error: problem });
      else if (ask.length >= MAX_READ_PATHS)
        results.set(p, { path: p, error: 'too many paths in one call' });
      else if (!results.has(p)) ask.push(p);
    }
    if (ask.length > 0) {
      const script = `cd /src
for p in ${ask.map(shq).join(' ')}; do
  b=$(printf %s "$p" | base64 | tr -d '\\n')
  if [ -L "$p" ]; then echo "E $b symlink"; continue; fi
  r=$(realpath -e -- "$p" 2>/dev/null) || { echo "E $b missing"; continue; }
  case "$r" in /src/*) ;; *) echo "E $b outside-workspace"; continue;; esac
  [ -f "$r" ] || { echo "E $b not-a-file"; continue; }
  sz=$(stat -c %s -- "$r")
  if [ "$sz" -gt ${READ_FILE_MAX} ]; then echo "E $b too-large"; continue; fi
  c=$(base64 < "$r" | tr -d '\\n')
  echo "F $b $c"
done`;
      const o = await this.utility(workspaceHostPath, script, signal, READ_FILES_CEILING, true);
      const seen = new Map<string, string[]>();
      for (const line of o.stdout.split('\n')) {
        const [kind, b, rest = ''] = line.split(' ');
        if ((kind === 'F' || kind === 'E') && b !== undefined) seen.set(b, [kind, rest]);
      }
      for (const p of ask) {
        const hit = seen.get(Buffer.from(p, 'utf-8').toString('base64'));
        if (hit === undefined) {
          results.set(p, { path: p, error: o.truncated ? 'output truncated' : 'no result' });
        } else if (hit[0] === 'F') {
          results.set(p, {
            path: p,
            content: Buffer.from(hit[1] ?? '', 'base64').toString('utf-8'),
          });
        } else {
          results.set(p, { path: p, error: hit[1] ?? 'unreadable' });
        }
      }
    }
    return paths.map((p) => results.get(p) ?? { path: p, error: 'no result' });
  }

  // ---- internals ----

  private get storage(): Storage {
    return this.deps.storage;
  }

  private stagingDir(plan: CheckRunPlan): string {
    const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '_');
    return join(
      this.deps.stagingRoot,
      safe(plan.goalId),
      String(plan.attemptN),
      safe(plan.checkId),
    );
  }

  private async stage(plan: CheckRunPlan, dir: string): Promise<void> {
    await this.unstage(dir);
    await this.storage.mkdir(join(dir, 'out'));
    if (plan.workspace.mode !== 'snapshot') return;
    await this.storage.mkdir(join(dir, 'work'));
    await this.storage.mkdir(join(dir, 'locked'));
    for (const f of plan.lockedFiles) {
      const problem = relPathProblem(f.path);
      if (problem !== null) throw new Error(`locked file ${JSON.stringify(f.path)}: ${problem}`);
      const abs = join(dir, 'locked', f.path);
      await this.storage.mkdir(dirname(abs));
      await this.storage.writeAtomic(abs, f.content);
    }
  }

  private async unstage(dir: string): Promise<void> {
    try {
      await this.storage.remove(dir, { recursive: true });
    } catch (err) {
      this.deps.logger.warn('goal-verifier: could not remove check staging directory', {
        dir,
        error: errMsg(err),
      });
    }
  }

  private async readJUnit(dir: string): Promise<string | null> {
    const path = join(dir, 'out', 'junit.xml');
    try {
      const entry = (await this.storage.listEntries(join(dir, 'out'))).find(
        (e) => e.name === 'junit.xml',
      );
      if (!entry || entry.isDir) return null;
      if (entry.size === undefined || entry.size > JUNIT_MAX_BYTES) return null;
      return await this.storage.read(path);
    } catch (err) {
      this.deps.logger.warn('goal-verifier: could not read junit.xml', { error: errMsg(err) });
      return null;
    }
  }

  /** One throwaway container over `/src` (ro), no network. Throws on anything but a clean exit. */
  private async utility(
    workspaceHostPath: string,
    script: string,
    signal: AbortSignal,
    ceiling: number,
    allowTruncated = false,
  ): Promise<Outcome> {
    const name = `ethos-verify-util-${randomBytes(6).toString('hex')}`;
    const args = dockerRunArgs({
      image: this.deps.image,
      script,
      containerName: name,
      network: 'none',
      mounts: [{ hostPath: workspaceHostPath, containerPath: '/src', mode: 'ro' }],
      memoryMb: this.deps.memoryMb,
      diskMb: this.deps.diskMb,
      uid: this.deps.uid,
      gid: this.deps.gid,
    });
    const o = await this.exec(args, name, UTILITY_TIMEOUT_MS, signal, ceiling, {});
    if (o.spawnError !== null) throw new Error(o.spawnError);
    if (o.timedOut) throw new Error('workspace inspection timed out');
    if (o.truncated && !allowTruncated) throw new Error('workspace inspection output too large');
    if (!o.truncated && o.exitCode !== 0)
      throw new Error(
        `workspace inspection failed (exit ${o.exitCode}): ${o.stderr.trim().slice(0, 500)}`,
      );
    return o;
  }

  /**
   * `docker rm -f`, then wait until the name is gone. A second concurrent `rm -f` (streamChild's
   * killContainer races this one) returns at once with "removal already in progress", so the
   * inspect loop is what makes "no container left" true when this resolves.
   */
  private async rmForce(name: string): Promise<void> {
    await new Promise<void>((resolve) => {
      const p = spawn('docker', ['rm', '-f', name], { stdio: 'ignore' });
      p.on('close', () => resolve());
      p.on('error', (err) => {
        this.deps.logger.debug('goal-verifier: docker rm -f failed', { name, error: err.message });
        resolve();
      });
    });
    for (let i = 0; i < 50; i++) {
      if ((await this.inspect(name)) === null) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    this.deps.logger.warn('goal-verifier: check container still present after rm -f', { name });
  }

  private inspect(name: string): Promise<unknown> {
    return new Promise((resolve) => {
      const p = spawn('docker', ['inspect', name], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      p.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf-8');
      });
      p.on('close', (code) => {
        if (code !== 0) return resolve(null);
        try {
          resolve(JSON.parse(out));
        } catch {
          resolve(null);
        }
      });
      p.on('error', () => resolve(null));
    });
  }

  private async exec(
    args: string[],
    name: string,
    timeoutMs: number,
    signal: AbortSignal,
    ceiling: number,
    passEnv: Record<string, string>,
  ): Promise<Outcome> {
    await this.rmForce(name);
    if (signal.aborted) throw new ExecAbortedError();
    const out: Outcome = {
      exitCode: null,
      timedOut: false,
      truncated: false,
      stdout: '',
      stderr: '',
      spawnError: null,
      attestation: null,
    };
    const child = spawn('docker', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(Object.keys(passEnv).length > 0 ? { env: { ...process.env, ...passEnv } } : {}),
    });
    const kill = () => {
      void this.rmForce(name);
    };
    let polling = true;
    const poll = (async () => {
      for (let i = 0; i < 40 && polling && out.attestation === null; i++) {
        const raw = await this.inspect(name);
        if (raw !== null) {
          out.attestation = attestationFromInspect(raw);
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    try {
      const stream = withByteCeiling(
        streamChild(child, { timeoutMs, signal }, kill),
        ceiling,
        () => {
          out.truncated = true;
          child.kill('SIGKILL');
          kill();
        },
      );
      for await (const c of stream) {
        if (out.truncated) continue; // withByteCeiling's own marker chunk
        if (c.stream === 'stdout') out.stdout += c.data;
        else if (c.stream === 'stderr') out.stderr += c.data;
        else if (c.stream === 'exit') out.exitCode = c.code;
      }
    } catch (err) {
      if (err instanceof ExecTimeoutError) out.timedOut = true;
      else if (err instanceof ExecAbortedError) throw err;
      else out.spawnError = errMsg(err);
    } finally {
      polling = false;
      await poll;
      await this.rmForce(name);
    }
    return out;
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function splitSections(stdout: string, tok: string): Map<string, string> {
  const re = new RegExp(`\\n${tok}:([a-z]+)\\n`, 'g');
  const marks = [...stdout.matchAll(re)];
  const sections = new Map<string, string>();
  marks.forEach((m, idx) => {
    const start = (m.index ?? 0) + m[0].length;
    const end = marks[idx + 1]?.index ?? stdout.length;
    sections.set(m[1] ?? '', stdout.slice(start, end));
  });
  return sections;
}

function parseListing(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split('\n')) {
    const b = line.lastIndexOf('|');
    const a = b < 0 ? -1 : line.lastIndexOf('|', b - 1);
    if (a < 0) continue;
    map.set(line.slice(0, a), line.slice(a + 1));
  }
  return map;
}

/** A = added, D = removed, M = size or mtime changed. */
function diffListings(
  baseline: string,
  now: string,
): Array<{ kind: 'A' | 'D' | 'M'; path: string }> {
  const before = parseListing(baseline);
  const after = parseListing(now);
  const out: Array<{ kind: 'A' | 'D' | 'M'; path: string }> = [];
  for (const [p, v] of after) {
    const old = before.get(p);
    if (old === undefined) out.push({ kind: 'A', path: p });
    else if (old !== v) out.push({ kind: 'M', path: p });
  }
  for (const p of before.keys()) if (!after.has(p)) out.push({ kind: 'D', path: p });
  return out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}
