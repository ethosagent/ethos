import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  attestationFromInspect,
  ExecAbortedError,
  ExecTimeoutError,
  ForbiddenMountError,
  streamChild,
  vetBindMountSource,
  withByteCeiling,
} from '@ethosagent/execution-docker';
import type { SandboxAttestation, Storage } from '@ethosagent/types';
import { sha256Hex } from './canonical';
import {
  assertEnvNames,
  assertMountText,
  buildCheckCreateArgs,
  buildUtilityArgs,
  checkContainerName,
  cliEnv,
  relPathProblem,
} from './docker-sandbox-args';
import { type DockerCheckSandboxDeps, type Outcome, validateLimits } from './docker-sandbox-deps';
import {
  causeForPrelude,
  changeSummary,
  FREEZE_UNSETTLED,
  freezeExecArgs,
  gitDisplayScript,
  LISTING_FIND_FAILED,
  LISTING_HASH_FAILED,
  LISTING_TOO_LARGE,
  listingScript,
  MAKE_READONLY_DIRS,
  MAKE_SNAPSHOT_DIRS,
  OUT_DIR,
  PRELUDE_UNSTABLE,
  parseUtilityListing,
  preludeProblem,
  SandboxInspectionError,
  SNAPSHOT_PRELUDE,
  setupExecArgs,
  shq,
  tail,
  WORK_DIR,
} from './docker-sandbox-scripts';
import { JUNIT_DEFAULT_MAX_BYTES } from './junit';
import { compareListings, type ListingChange } from './manifest-listing';
import type {
  CheckRunPlan,
  CheckRunResult,
  CheckSandbox,
  SetupCause,
  WorkspaceManifest,
} from './sandbox';
import { readSingleRegularFile, tarReadLimit } from './tar';

export {
  assertEnvNames,
  buildCheckCreateArgs,
  buildUtilityArgs,
  checkContainerName,
  cliEnv,
} from './docker-sandbox-args';
export type { DockerCheckSandboxDeps } from './docker-sandbox-deps';
export {
  causeForPrelude,
  FREEZE_SCRIPT,
  FREEZE_UNSETTLED,
  freezeExecArgs,
  gitDisplayScript,
  JUNIT_REPORT_PATH,
  OUT_DIR,
  PRELUDE_NOSPACE,
  SandboxInspectionError,
  SNAPSHOT_PRELUDE,
  setupExecArgs,
  WORK_DIR,
} from './docker-sandbox-scripts';

/** Per-container stdout+stderr ceiling (decisions D1: captured bytes are capped at 1 MiB). */
const OUTPUT_CEILING = 1024 * 1024;
/** Default cap of `/out/junit.xml` (`limits.junitBytes`); over it the cause is 'limit'. The ONE value: `parseJUnit` defaults to it too. */
const JUNIT_MAX_BYTES = JUNIT_DEFAULT_MAX_BYTES;
const DIFF_TEXT_CAP = 256 * 1024;
const UTILITY_TIMEOUT_MS = 120_000;
/** Apparent size (bytes) above which one file makes the listing fail with cause 'workspace'. */
const FILE_BYTES = 1024 * 1024 * 1024;
const PRELUDE_TIMEOUT_MS = 300_000;
const CLI_TIMEOUT_MS = 120_000;
const INFO_TIMEOUT_MS = 10_000;
const CP_TIMEOUT_MS = 30_000;
/** The freeze's per-attempt floor: a tiny `cpTimeoutMs` (a test seam) must not make every freeze time out. */
const FREEZE_MIN_TIMEOUT_MS = 2_000;
const LISTING_CEILING = 64 * 1024 * 1024;
const DIFF_CEILING = 16 * 1024 * 1024;
const READ_FILES_CEILING = 32 * 1024 * 1024;
const READ_FILE_MAX = 1024 * 1024;
const MAX_READ_PATHS = 100;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/;
const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/**
 * Runs checks in a long-lived-for-one-check container (decisions P19): `docker create` (idle
 * PID 1, hardened flags from execution-docker's buildKeepAliveArgs) -> `docker start` ->
 * `docker exec` prelude (copies /src to /work, overlays /locked, R13 stability check; its exit
 * code decides setup failure) -> `docker exec` check (its exit code is the result) ->
 * freeze (`docker exec` as the check uid: `kill -KILL -1` until /proc shows none left) ->
 * `docker cp` the junit out as a tar stream -> `docker rm -f`. The only process spawn in this
 * package is `docker` (this file).
 *
 * The scripts (`SNAPSHOT_PRELUDE`, `FREEZE_SCRIPT`, the listing and git display scripts, `causeForPrelude`) live in
 * docker-sandbox-scripts.ts and the argv builders (`assertEnvNames`, `cliEnv`, `checkContainerName`, ...) in
 * docker-sandbox-args.ts; both are re-exported here, so the enforcers named below keep their import path.
 *
 * Guarantees, each with its enforcer (rule 12):
 * - No host path the worker wrote is ever opened: /work and /out live on the container layer and
 *   junit comes out through `readJUnit` + `readSingleRegularFile` (tar.ts: one regular file,
 *   capped), pinned by the symlink/FIFO/oversize cases in docker-sandbox.it.test.ts.
 * - A check cannot turn its own failure into setupFailed: setup is decided by the prelude exec's
 *   exit code (`run`), and create/start by the docker CLI's exit code, never by stderr text or
 *   exit 125 of the check; pinned by the "forges the old marker" and "exit 125" IT cases.
 * - The only host files the container can see are the workspace (/src, ro, vetted by
 *   `vetBindMountSource`: forbidden roots, aliases, realpath, ethos home) and the locked files
 *   WE staged (/locked, ro, `stage`, unique per run, removed in `run`'s finally).
 * - setupFailed carries a cause (P21, P26): 'workspace' only from exit codes our own scripts set
 *   (PRELUDE_TREE/PRELUDE_LOCKED, R13 after the retry, LISTING_* codes), 'limit' from a timeout,
 *   the prelude's own disk-full probe (PRELUDE_NOSPACE) or an output ceiling, 'infra' for
 *   everything docker or the request itself did. No cause reads stderr or a file name
 *   (`causeForPrelude` takes only the exit code and the timeout). D3 maps workspace -> check FAIL,
 *   limit/infra -> unverifiable. Pinned by the P21/P26 cases in docker-sandbox.it.test.ts (chmod
 *   000 file/dir, also named like the ENOSPC sentence, locked-path blockers, R13, bad image, env
 *   refusal, timeouts, listing ceiling, per-file bound, exit 94 with tiny tmpfs mounts) and
 *   docker-args.test.ts (`causeForPrelude`).
 * - A file larger than `limits.fileBytes` (apparent size, sparse files included) makes the listing
 *   exit LISTING_TOO_LARGE -> 'workspace', so a 64 GiB sparse file is a fail, not a slow listing.
 * - Outputs are read on a frozen container (P19 amendment): after the check exec returns, `freeze`
 *   kills every process of the check uid (FREEZE_SCRIPT, verified against /proc) before `docker cp`
 *   and the exit-code probe, so no detached child can steer `junitCause` between the two reads.
 *   Pinned by the Q2d watcher and blind-toggler ITs (docker-sandbox.it.test.ts) and by the exec order
 *   in docker-sandbox-fake.test.ts.
 * - Env reaches the container by name (`-e NAME`), the docker CLI sees only a minimal base env
 *   plus declared names, DOCKER_* and friends are refused (`assertEnvNames`, `cliEnv`).
 * - changedPaths are git-independent (`manifest`/`diff` over a content-hash listing of every
 *   path, manifest-listing.ts); git only renders display text (`gitDisplayScript`).
 * - Concurrent runs of the same check do not collide: container names and staging dirs carry a
 *   random suffix (`checkContainerName`, `newStagingDir`).
 *
 * Limitations (no enforcer, stated as such):
 * - A worker can force junitCause 'limit' at will: write more than `limits.junitBytes` (default
 *   8 MiB) to /out/junit.xml, keep spawning so the freeze cannot settle (exit 97), or kill the
 *   freezer (137, 143), starve its pids (254, 126) or stop it (a timeout): `freeze` maps all of those to 'limit'. So is a
 *   container that is stopped or gone and a daemon error on `docker exec`: Docker 27 reports those with exit 1 (the
 *   code a worker-killed freezer can also give), so `freeze` cannot tell them apart. Only a CLI that could not
 *   spawn (or died on a signal), or exit 125, is 'infra'. D3 judges a non-zero exit first (P25 amendment 2), so 'limit' only turns an
 *   exit-0 run into review (unverifiable), never into a pass. Raising `junitBytes` does not cure it.
 * - `manifest()` accepts an empty tree; a goal locked on an EMPTY workspace never captures a baseline
 *   (baseline.ts `captureBaseline` refuses it), so verifying it is unverifiable.
 * - A worker can still force cause 'limit' (unverifiable, never a pass) with a tree that is merely
 *   huge: millions of small files or many large files under `limits.fileBytes` exhaust the prelude,
 *   listing or disk limits. Raising `limits` does not cure it; D4 must treat repeated 'limit' on a
 *   goal as an escalation to a human, not an operator problem.
 * - `--storage-opt size=` is passed when diskMb > 0 and only works on daemons that support it
 *   (overlay2 on xfs with pquota, btrfs, zfs); elsewhere `docker create` fails and every run is
 *   a setup failure, so the caller must pass 0 there (Docker Desktop's driver refuses it).
 *   Without a quota a check can fill the container layer (the daemon's disk) until its timeout.
 * - Secrets reach the container as env (`docker inspect` on the host shows them) and the worker's
 *   own check code can read them; they are not hidden from the code under test.
 * - A repo-local `.git/config` clean/smudge filter or `.gitattributes` can still execute inside
 *   the display utility container (no network, /src ro, no secrets, output capped) and can only
 *   affect the diff TEXT, never changedPaths.
 * - A daemon that dies mid-check surfaces as the check's non-zero exit (fails closed), not as
 *   setupFailed.
 * - `readonly` workspaces run on the live /src with no R13 stability check (the check sees
 *   whatever the worker is writing); only snapshot mode is stable.
 * - Needs bash and GNU coreutils/findutils in the image (`find -printf`, `cp -a -t`,
 *   `sha256sum -z`); alpine/busybox is unsupported.
 */
export class DockerCheckSandbox implements CheckSandbox {
  constructor(private readonly deps: DockerCheckSandboxDeps) {
    if (!Number.isInteger(deps.uid) || deps.uid <= 0) {
      throw new Error('DockerCheckSandbox refuses to run checks as root: uid must be > 0');
    }
    if (!Number.isInteger(deps.gid) || deps.gid <= 0) {
      throw new Error('DockerCheckSandbox refuses to run checks as root: gid must be > 0');
    }
    validateLimits(deps.limits);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const r = await this.cli(['info'], { timeoutMs: INFO_TIMEOUT_MS });
      return r.exitCode === 0 && !r.timedOut;
    } catch {
      return false;
    }
  }

  async run(plan: CheckRunPlan, signal: AbortSignal): Promise<CheckRunResult> {
    const t0 = Date.now();
    const fail = (stderr: string, setupCause: SetupCause): CheckRunResult => ({
      exitCode: null,
      timedOut: false,
      setupFailed: true,
      setupCause,
      stdout: '',
      stderr,
      stdoutTruncated: false,
      stderrTruncated: false,
      junit: null,
      junitCause: null,
      durationMs: Date.now() - t0,
      attestation: null,
    });
    const snapshot = plan.workspace.mode === 'snapshot';
    let env: Record<string, string>;
    try {
      assertEnvNames(Object.keys(plan.env));
      env = cliEnv(plan.env);
      this.vetWorkspace(plan.workspace.hostPath);
      if (!snapshot && plan.lockedFiles.length > 0) {
        throw new Error('locked files cannot be restored into a readonly workspace');
      }
      for (const f of plan.lockedFiles) {
        const problem = relPathProblem(f.path);
        if (problem !== null) throw new Error(`locked file ${JSON.stringify(f.path)}: ${problem}`);
      }
    } catch (err) {
      return fail(errMsg(err), 'infra');
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      let dir: string | null = null;
      const name = checkContainerName(plan);
      try {
        dir = this.newStagingDir(plan);
        const stagingDir = dir;
        if (snapshot) {
          vetBindMountSource(stagingDir, { denyEthosHome: false });
          await this.stage(plan, stagingDir);
        }
        const args = buildCheckCreateArgs({
          plan,
          stagingDir,
          containerName: name,
          memoryMb: this.deps.memoryMb,
          diskMb: this.deps.diskMb,
          uid: this.deps.uid,
          gid: this.deps.gid,
        });
        const created = await this.cli(args, { env, timeoutMs: CLI_TIMEOUT_MS, signal });
        if (created.exitCode !== 0) {
          return fail(
            `docker create failed: ${tail(created.stderr || created.spawnError || '')}`,
            'infra',
          );
        }
        const started = await this.cli(['start', name], { timeoutMs: CLI_TIMEOUT_MS, signal });
        if (started.exitCode !== 0) {
          return fail(
            `docker start failed: ${tail(started.stderr || started.spawnError || '')}`,
            'infra',
          );
        }
        const attestation = await this.attest(name);
        const mk = await this.cli(
          setupExecArgs(name, snapshot ? MAKE_SNAPSHOT_DIRS : MAKE_READONLY_DIRS, true),
          { timeoutMs: CLI_TIMEOUT_MS, signal },
        );
        if (mk.exitCode !== 0) return fail(`setup failed: ${tail(mk.stderr)}`, 'infra');
        if (snapshot) {
          const pre = await this.cli(setupExecArgs(name, SNAPSHOT_PRELUDE, false), {
            timeoutMs: this.deps.limits?.preludeTimeoutMs ?? PRELUDE_TIMEOUT_MS,
            signal,
          });
          if (pre.exitCode === PRELUDE_UNSTABLE && !pre.timedOut) {
            if (attempt === 0) continue;
            return fail('workspace changed during verification', 'workspace');
          }
          if (pre.exitCode !== 0 || pre.timedOut) {
            return fail(`setup failed: ${preludeProblem(pre)}`, causeForPrelude(pre));
          }
        }
        const o = await this.streamDocker(
          ['exec', '-w', snapshot ? WORK_DIR : '/src', name, 'bash', '-lc', plan.run],
          name,
          plan.timeoutSec * 1000,
          signal,
          OUTPUT_CEILING,
          cliEnv(),
          false,
        );
        if (o.spawnError !== null) return fail(o.spawnError, 'infra');
        let j: { junit: string | null; cause: SetupCause | null } = { junit: null, cause: null };
        if (plan.wantJUnit && !o.timedOut) {
          // Every process the check started is stopped BEFORE any output read (P19 amendment), so the
          // cp and the probe see one frozen state the worker can no longer steer.
          const frozen = await this.freeze(name, signal);
          j = frozen === null ? await this.readJUnit(name, signal) : { junit: null, cause: frozen };
        }
        return {
          exitCode: o.exitCode,
          timedOut: o.timedOut,
          setupFailed: false,
          setupCause: null,
          stdout: o.stdout,
          stderr: o.stderr,
          stdoutTruncated: o.truncated,
          stderrTruncated: o.truncated,
          junit: j.junit,
          junitCause: j.cause,
          durationMs: Date.now() - t0,
          attestation,
        };
      } catch (err) {
        if (err instanceof ExecAbortedError) throw err;
        return fail(errMsg(err), 'infra');
      } finally {
        await this.rmForce(name);
        if (dir !== null) await this.unstage(dir);
      }
    }
    return fail('workspace changed during verification', 'workspace');
  }

  async manifest(workspaceHostPath: string, signal: AbortSignal): Promise<WorkspaceManifest> {
    const { listing, head } = await this.listWorkspace(workspaceHostPath, signal, true);
    // An empty tree is a valid manifest (sha of ''): the worker's live tree can be emptied (Q1). Only
    // the baseline step refuses an empty baseline (baseline.ts captureBaseline).
    return {
      sha256: sha256Hex(listing),
      gitHead: head !== null && GIT_SHA_RE.test(head) ? head : null,
      listing,
    };
  }

  async diff(
    i: { workspaceHostPath: string; gitHead: string | null; baselineManifest: string },
    signal: AbortSignal,
  ): Promise<{ text: string; changedPaths: string[]; truncated: boolean }> {
    if (i.gitHead !== null && !GIT_SHA_RE.test(i.gitHead)) throw new Error('invalid git head');
    // changedPaths come ONLY from comparing the two content-hash listings (throws on a missing baseline).
    const { listing } = await this.listWorkspace(i.workspaceHostPath, signal, false);
    let changes: ListingChange[];
    try {
      // An EMPTY current tree is a real worker state (`rm -rf *`): every baseline path is deleted.
      // Only an empty or malformed BASELINE throws (compareListings).
      changes = compareListings(i.baselineManifest, listing);
    } catch (err) {
      throw new SandboxInspectionError(errMsg(err), 'infra');
    }
    const changedPaths = changes.map((c) => c.path);
    // The authoritative summary goes FIRST: the worker influences how long the git text is, so
    // the cap below can only cut that text, never this summary (pinned by the M3 IT case).
    let text = changeSummary(changes);
    let truncated = false;
    if (i.gitHead !== null) {
      // Display text only. Anything the worker's .git does here cannot reach changedPaths.
      const o = await this.utility(
        i.workspaceHostPath,
        gitDisplayScript(i.gitHead),
        signal,
        DIFF_CEILING,
        true,
      );
      text += o.stdout;
      truncated = o.truncated;
    }
    const bytes = Buffer.from(text, 'utf-8');
    const over = bytes.byteLength > DIFF_TEXT_CAP;
    return {
      text: over ? bytes.subarray(0, DIFF_TEXT_CAP).toString('utf-8') : text,
      changedPaths,
      truncated: over || truncated,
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

  private vetWorkspace(hostPath: string): void {
    assertMountText(hostPath);
    vetBindMountSource(hostPath, {
      ...(this.deps.ethosHome !== undefined ? { ethosHome: this.deps.ethosHome } : {}),
    });
  }

  /** Unique per run; ids that could leave `stagingRoot` are refused. */
  private newStagingDir(plan: CheckRunPlan): string {
    for (const id of [plan.goalId, plan.checkId]) {
      if (!ID_RE.test(id) || id.includes('..')) {
        throw new Error(`id ${JSON.stringify(id)} is not usable in a staging path`);
      }
    }
    return join(
      this.deps.stagingRoot,
      `${plan.goalId}-${plan.attemptN}-${plan.checkId}-${randomBytes(6).toString('hex')}`,
    );
  }

  /** Stages ONLY the locked files we write; the worker sees them through a read-only mount. */
  private async stage(plan: CheckRunPlan, dir: string): Promise<void> {
    await this.storage.mkdir(join(dir, 'locked'));
    for (const f of plan.lockedFiles) {
      const problem = relPathProblem(f.path);
      if (problem !== null) throw new Error(`locked file ${JSON.stringify(f.path)}: ${problem}`);
      const abs = join(dir, 'locked', f.path);
      await this.storage.mkdir(join(abs, '..'));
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

  private async attest(name: string): Promise<SandboxAttestation | null> {
    const raw = await this.inspect(name);
    return raw === null ? null : attestationFromInspect(raw);
  }

  /**
   * Stops every process of the check uid (FREEZE_SCRIPT), up to 3 attempts of `max(cpTimeoutMs, 2 s)` each. Returns null
   * when settled, else the junit cause (P26): 'infra' ONLY when the CLI could not spawn or was killed, or exit 125
   * (harmless: the worker cannot produce those). Every other outcome is 'limit': the worker can produce each of
   * them: keep spawning (97), kill the freezer (137, 143), starve its pids (254, or 126 when the exec cannot
   * start), or stop it (timeout). Docker 27 reports "container is not running" / "no such container" and daemon
   * errors on `docker exec` with exit 1, indistinguishable from a worker-killed freezer, so a vanished container
   * or a daemon hiccup is 'limit' too (a LIMITATION: it is unverifiable either way, check-run.ts maps both causes to unverifiable). A worker can therefore force 'limit', never a pass
   * (rule-12 limitation in the class header). Pinned by docker-sandbox-fake.test.ts "a freezer exit that is not
   * docker's own failure is limit".
   */
  private async freeze(name: string, signal: AbortSignal): Promise<SetupCause | null> {
    let cause: SetupCause = 'limit';
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.cli(freezeExecArgs(name, this.deps.uid, this.deps.gid), {
        timeoutMs: Math.max(this.deps.limits?.cpTimeoutMs ?? CP_TIMEOUT_MS, FREEZE_MIN_TIMEOUT_MS),
        signal,
      });
      if (!r.timedOut && r.spawnError === null && r.exitCode === 0) return null;
      const dockerFault =
        !r.timedOut && (r.spawnError !== null || r.exitCode === null || r.exitCode === 125);
      cause = dockerFault ? 'infra' : 'limit';
    }
    this.deps.logger.debug('goal-verifier: could not freeze the check processes', { cause });
    return cause;
  }

  /**
   * `docker cp <ctr>:/out/junit.xml -`, parsed by tar.ts: one regular file <= `limits.junitBytes`, else null.
   * The daemon resolves the path inside the container; a planted symlink/FIFO/directory arrives
   * as a refused tar entry. Bounded by a byte cap, CP_TIMEOUT_MS and the abort signal.
   */
  private async readJUnit(
    name: string,
    signal: AbortSignal,
  ): Promise<{ junit: string | null; cause: SetupCause | null }> {
    const none = (cause: SetupCause) => ({ junit: null, cause });
    const maxBytes = this.deps.limits?.junitBytes ?? JUNIT_MAX_BYTES;
    const limit = tarReadLimit(maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    let timedOut = false;
    const child = spawn('docker', ['cp', `${name}:${OUT_DIR}/junit.xml`, '-'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: cliEnv(),
    });
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, this.deps.limits?.cpTimeoutMs ?? CP_TIMEOUT_MS);
      const onAbort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (c: Buffer) => {
        total += c.length;
        if (total > limit) {
          over = true;
          child.kill('SIGKILL');
          return;
        }
        chunks.push(c);
      });
      child.on('close', (c) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(c);
      });
      child.on('error', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      });
    });
    if (signal.aborted) throw new ExecAbortedError();
    if (over) {
      this.deps.logger.debug('goal-verifier: junit.xml refused', { reason: 'cp-output-too-large' });
      return none('limit');
    }
    if (timedOut || code !== 0) {
      this.deps.logger.debug('goal-verifier: junit.xml refused', {
        reason: timedOut ? 'cp-timeout' : 'cp-failed',
      });
      return none(await this.junitProblemCause(name, signal));
    }
    const r = readSingleRegularFile(Buffer.concat(chunks), 'junit.xml', maxBytes);
    if (!r.ok) {
      this.deps.logger.debug('goal-verifier: junit.xml refused', { reason: r.reason });
      // The tar entry type is the daemon's own report of what the check left at the path.
      return none(
        r.reason === 'too-large' ? 'limit' : r.reason === 'not-regular' ? 'workspace' : 'infra',
      );
    }
    return { junit: r.content.toString('utf-8'), cause: null };
  }

  /**
   * `docker cp` failed or hung: ask the container (exit code only, P26) whether a plain regular
   * file is there. Missing, a symlink, a FIFO or a directory is what the check left (workspace); a
   * regular file we still could not copy is docker's fault (infra), and so is a failed probe.
   */
  private async junitProblemCause(name: string, signal: AbortSignal): Promise<SetupCause> {
    const probe = await this.cli(
      setupExecArgs(name, `[ -f ${OUT_DIR}/junit.xml ] && [ ! -L ${OUT_DIR}/junit.xml ]`, false),
      { timeoutMs: this.deps.limits?.cpTimeoutMs ?? CP_TIMEOUT_MS, signal },
    );
    if (probe.timedOut || probe.spawnError !== null) return 'infra';
    if (probe.exitCode === 1) return 'workspace';
    return 'infra';
  }

  /** The content-hash listing of every path under `/src` (`.git` included), via a utility container. */
  private async listWorkspace(
    workspaceHostPath: string,
    signal: AbortSignal,
    withHead: boolean,
  ): Promise<{ listing: string; head: string | null }> {
    const tok = `ETHOS-${randomBytes(12).toString('hex')}`;
    const o = await this.utility(
      workspaceHostPath,
      listingScript(tok, withHead, this.deps.limits?.fileBytes ?? FILE_BYTES),
      signal,
      this.deps.limits?.listingBytes ?? LISTING_CEILING,
    );
    return parseUtilityListing(o.stdout, tok, withHead);
  }

  /** One throwaway container over `/src` (ro), no network. Throws on anything but a clean exit. */
  private async utility(
    workspaceHostPath: string,
    script: string,
    signal: AbortSignal,
    ceiling: number,
    allowTruncated = false,
  ): Promise<Outcome> {
    try {
      this.vetWorkspace(workspaceHostPath);
    } catch (err) {
      throw new SandboxInspectionError(errMsg(err), 'infra');
    }
    const name = `ethos-verify-util-${randomBytes(6).toString('hex')}`;
    const args = buildUtilityArgs({
      image: this.deps.image,
      script,
      containerName: name,
      workspaceHostPath,
      memoryMb: this.deps.memoryMb,
      diskMb: this.deps.diskMb,
      uid: this.deps.uid,
      gid: this.deps.gid,
    });
    const o = await this.streamDocker(
      args,
      name,
      this.deps.limits?.utilityTimeoutMs ?? UTILITY_TIMEOUT_MS,
      signal,
      ceiling,
      cliEnv(),
      true,
    );
    if (o.spawnError !== null) throw new SandboxInspectionError(o.spawnError, 'infra');
    if (o.timedOut) throw new SandboxInspectionError('workspace inspection timed out', 'limit');
    if (o.truncated && !allowTruncated) {
      throw new SandboxInspectionError('workspace inspection output too large', 'limit');
    }
    if (!o.truncated && o.exitCode !== 0) {
      throw new SandboxInspectionError(
        `workspace inspection failed (exit ${o.exitCode}): ${o.stderr.trim().slice(0, 500)}`,
        o.exitCode === LISTING_TOO_LARGE ||
          o.exitCode === LISTING_FIND_FAILED ||
          o.exitCode === LISTING_HASH_FAILED
          ? 'workspace'
          : 'infra',
      );
    }
    return o;
  }

  /** A short docker CLI call with captured, capped output. Never throws except on abort. */
  private cli(
    args: string[],
    o: { env?: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
  ): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      const out: Outcome = {
        exitCode: null,
        timedOut: false,
        truncated: false,
        stdout: '',
        stderr: '',
        spawnError: null,
      };
      if (o.signal?.aborted) return reject(new ExecAbortedError());
      const child = spawn('docker', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: o.env ?? cliEnv(),
      });
      const cap = 64 * 1024;
      child.stdout.on('data', (c: Buffer) => {
        if (out.stdout.length < cap) out.stdout += c.toString('utf-8');
      });
      child.stderr.on('data', (c: Buffer) => {
        if (out.stderr.length < cap) out.stderr += c.toString('utf-8');
      });
      const timer = setTimeout(() => {
        out.timedOut = true;
        child.kill('SIGKILL');
      }, o.timeoutMs);
      const onAbort = () => {
        child.kill('SIGKILL');
        clearTimeout(timer);
        reject(new ExecAbortedError());
      };
      o.signal?.addEventListener('abort', onAbort, { once: true });
      const done = () => {
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
      };
      child.on('close', (code) => {
        done();
        out.exitCode = code;
        resolve(out);
      });
      child.on('error', (err) => {
        done();
        out.spawnError = err.message;
        resolve(out);
      });
    });
  }

  /**
   * `docker rm -f`, then wait until the name is gone. A second concurrent `rm -f` (streamChild's
   * killContainer races this one) returns at once with "removal already in progress", so the
   * inspect loop is what makes "no container left" true when this resolves.
   */
  private async rmForce(name: string): Promise<void> {
    await this.cli(['rm', '-f', name], { timeoutMs: CLI_TIMEOUT_MS }).catch(() => null);
    for (let i = 0; i < 50; i++) {
      if ((await this.inspect(name)) === null) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    this.deps.logger.warn('goal-verifier: check container still present after rm -f', { name });
  }

  private async inspect(name: string): Promise<unknown> {
    const r = await this.cli(['inspect', name], { timeoutMs: INFO_TIMEOUT_MS }).catch(() => null);
    if (r === null || r.exitCode !== 0) return null;
    try {
      return JSON.parse(r.stdout);
    } catch {
      return null;
    }
  }

  /** Streams one `docker run`/`docker exec` through streamChild + withByteCeiling. */
  private async streamDocker(
    args: string[],
    containerName: string,
    timeoutMs: number,
    signal: AbortSignal,
    ceiling: number,
    env: Record<string, string>,
    removeAfter: boolean,
  ): Promise<Outcome> {
    if (signal.aborted) throw new ExecAbortedError();
    const out: Outcome = {
      exitCode: null,
      timedOut: false,
      truncated: false,
      stdout: '',
      stderr: '',
      spawnError: null,
    };
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    const kill = () => {
      void this.rmForce(containerName);
    };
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
      if (removeAfter) await this.rmForce(containerName);
    }
    return out;
  }
}

function errMsg(err: unknown): string {
  if (err instanceof ForbiddenMountError) return `refusing to mount a forbidden path: ${err.path}`;
  return err instanceof Error ? err.message : String(err);
}
