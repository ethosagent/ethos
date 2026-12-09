// `ethos desktop` — operator commands for the desktop computer-use container (plan 08).
//
//   ethos desktop build-image [--variant base|office|eval]
//   ethos desktop ls [--json]
//   ethos desktop stop <session> [--json]
//   ethos desktop prune [--older-than 14d] [--json]
//   ethos desktop replay <session> [--run N] [--json]
//
// `--json` prints one JSON document through `deps.log` (stdout) instead of the table.
//
// Every failure is an `EthosError`, never a raw `Error`. Pinned by
// apps/ethos/src/commands/__tests__/desktop-build-image.test.ts and desktop-ops.test.ts.
//
// Digest pin: extensions/tools-desktop's `buildDesktopRunArgs` refuses an image ref without
// `@sha256:`, and a locally built image has no RepoDigest. `build-image` therefore pushes the
// image to a throwaway registry bound to 127.0.0.1, reads the manifest digest, pulls it back by
// digest (so the local store holds `<repo>@sha256:...`), and removes the registry. The printed
// ref runs with `--pull=never`; the registry itself is gone.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EthosError } from '@ethosagent/types';
import { splitJson } from '../json-output';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DesktopCommandDeps {
  /** extensions/tools-desktop, the docker build context. */
  contextDir: string;
  run(bin: string, argv: readonly string[], opts?: { cwd?: string }): Promise<CommandResult>;
  log(line: string): void;
  /** Pause between registry readiness retries. Defaults to a real timer. */
  sleep?(ms: number): Promise<void>;
  /** A currently free TCP port on 127.0.0.1. Defaults to asking the OS. */
  freePort?(): Promise<number>;
  /** The recording and container side of `ls | stop | prune | replay`. Defaults to the real stores. */
  openOps?(): Promise<DesktopOps>;
}

/** One recorded step, as `replay` prints it (the `desktop_steps` row, `SqliteDesktopSteps`). */
export interface RecordedStep {
  runSeq: number;
  step: number;
  /** Epoch ms. */
  ts: number;
  actor: 'agent' | 'human' | 'system';
  tool: string;
  effect: string;
  approval: 'none' | 'asked' | 'granted' | 'denied';
  framePath: string | null;
}

export interface RecordedSession {
  sessionId: string;
  runs: number;
  steps: number;
  /** Epoch ms. */
  lastTs: number;
}

/** What `ls | stop | prune | replay` touch: the recordings and the docker host. Fakes in tests. */
export interface DesktopOps {
  sessions(): Promise<RecordedSession[]>;
  steps(sessionId: string, runSeq?: number): Promise<RecordedStep[]>;
  /** Deletes rows (and their frames) recorded before the epoch-ms cutoff; returns the frames removed. */
  prune(cutoffMs: number): Promise<number>;
  /** Running desktop containers (`ethos.desktop=1`), by container name. */
  containers(): Promise<string[]>;
  removeContainer(name: string): Promise<void>;
  /** The container name of a session key (`containerNameFor`). */
  containerName(sessionId: string): string;
  /** Absolute path of a recorded frame (`framePath` is relative to the Storage root). */
  framePath(relative: string): string;
  now(): number;
  close(): void;
}

const VARIANTS = ['base', 'office', 'eval'] as const;
type Variant = (typeof VARIANTS)[number];

const USAGE = [
  'Usage: ethos desktop build-image [--variant base|office|eval]',
  '       ethos desktop ls [--json]',
  '       ethos desktop stop <session> [--json]',
  '       ethos desktop prune [--older-than 14d] [--json]',
  '       ethos desktop replay <session> [--run N] [--json]',
].join('\n');

function usageError(cause: string): EthosError {
  return new EthosError({ code: 'INVALID_INPUT', cause, action: USAGE });
}

function toolError(step: string, r: CommandResult): EthosError {
  const tail = (r.stderr || r.stdout).trim().split('\n').slice(-8).join('\n');
  return new EthosError({
    code: 'TOOL_EXECUTION_FAILED',
    cause: `${step} failed (exit ${r.code}): ${tail}`,
    action:
      'Check that Docker is running and that you are in a source checkout with pnpm installed.',
  });
}

function parseVariant(args: readonly string[]): Variant {
  let variant: Variant = 'base';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--variant') {
      const v = args[++i];
      const found = VARIANTS.find((x) => x === v);
      if (!found) throw usageError(`unknown variant ${v ?? '(missing)'}`);
      variant = found;
    } else {
      throw usageError(`unknown argument ${a}`);
    }
  }
  return variant;
}

async function must(deps: DesktopCommandDeps, step: string, bin: string, argv: string[]) {
  const r = await deps.run(bin, argv);
  if (r.code !== 0) throw toolError(step, r);
  return r;
}

async function buildImage(args: readonly string[], deps: DesktopCommandDeps): Promise<void> {
  const variant = parseVariant(args);
  const ctx = deps.contextDir;
  deps.log(`Building desktopd and the ${variant} image (first build downloads about 1 GB)...`);
  await must(deps, 'building desktopd', 'pnpm', ['--dir', ctx, 'run', 'build:daemon']);
  const local = `ethos-desktop:${variant}`;
  await must(deps, 'docker build', 'docker', [
    'build',
    '--target',
    variant,
    '-f',
    join(ctx, 'image', 'Dockerfile'),
    '-t',
    local,
    ctx,
  ]);

  const registry = `ethos-desktop-registry-${process.pid}`;
  // A fixed host port, not `-p 127.0.0.1::5000`: on Docker Desktop the daemon could not reach a
  // dynamically mapped loopback port when pushing (observed during M1), but reaches a fixed one.
  const hostPort = await (deps.freePort ?? osFreePort)();
  await must(deps, 'starting the throwaway registry', 'docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    registry,
    '-p',
    `127.0.0.1:${hostPort}:5000`,
    'registry:2',
  ]);
  try {
    const remote = `127.0.0.1:${hostPort}/ethos-desktop:${variant}`;
    await must(deps, 'docker tag', 'docker', ['tag', local, remote]);
    // The registry container accepts connections a moment after `docker run -d` returns.
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let pushed = await deps.run('docker', ['push', remote]);
    for (
      let i = 0;
      i < 60 && pushed.code !== 0 && /connection refused|EOF/.test(pushed.stderr);
      i++
    ) {
      await sleep(500);
      pushed = await deps.run('docker', ['push', remote]);
    }
    if (pushed.code !== 0) throw toolError('docker push', pushed);
    const inspect = await must(deps, 'reading the digest', 'docker', [
      'image',
      'inspect',
      '--format',
      '{{index .RepoDigests 0}}',
      remote,
    ]);
    const ref = inspect.stdout.trim();
    if (!ref.includes('@sha256:')) throw toolError('reading the digest', inspect);
    await must(deps, 'docker rmi', 'docker', ['rmi', remote]);
    await must(deps, 'docker pull by digest', 'docker', ['pull', ref]);
    deps.log('');
    deps.log('Built. Add this to ~/.ethos/config.yaml:');
    deps.log('');
    // packages/config parses flat dotted keys only (parse.ts); a nested `desktop:` block is ignored.
    deps.log('desktop.enabled: true');
    deps.log(`desktop.image: ${ref}`);
    const cfgVariant = variant === 'eval' ? 'base' : variant;
    if (cfgVariant !== 'base') deps.log(`desktop.variant: ${cfgVariant}`);
  } finally {
    // `--rm` removes the stopped container; -f also covers a registry that never became ready.
    await deps.run('docker', ['rm', '-f', registry]);
  }
}

function osFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() =>
        addr && typeof addr === 'object'
          ? res(addr.port)
          : rej(
              new EthosError({
                code: 'TOOL_EXECUTION_FAILED',
                cause: 'could not reserve a local TCP port for the throwaway registry',
                action: 'Free a local port and retry.',
              }),
            ),
      );
    });
  });
}

function findContextDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'extensions', 'tools-desktop');
    if (existsSync(join(candidate, 'image', 'Dockerfile'))) return resolve(candidate);
    dir = dirname(dir);
  }
  throw new EthosError({
    code: 'NOT_FOUND',
    cause: 'extensions/tools-desktop/image/Dockerfile was not found',
    action: 'Run `ethos desktop build-image` from a source checkout of Ethos.',
  });
}

const realRun: DesktopCommandDeps['run'] = (bin, argv, opts) =>
  new Promise((res, rej) => {
    execFile(
      bin,
      [...argv],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(opts?.cwd ? { cwd: opts.cwd } : {}) },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') rej(err);
        else res({ code: err ? (err.code as number) : 0, stdout, stderr });
      },
    );
  });

// ---------------------------------------------------------------------------
// ls | stop | prune | replay (plan 08 Task 5.3)
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const DEFAULT_RETAIN_DAYS = 14;

/** `14d` or `36h` to milliseconds. */
function parseAge(raw: string | undefined): number {
  const m = raw === undefined ? null : /^(\d+)(d|h)$/.exec(raw);
  if (!m?.[1] || Number(m[1]) < 1)
    throw usageError(`--older-than must look like 14d or 36h, got ${raw ?? '(missing)'}`);
  return Number(m[1]) * (m[2] === 'h' ? 3_600_000 : DAY_MS);
}

function notFound(cause: string, action: string): EthosError {
  return new EthosError({ code: 'NOT_FOUND', cause, action });
}

function stamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129_600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

/** Left-aligned columns, two spaces apart, no trailing space. */
function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length))) ?? [];
  return rows.map((r) =>
    r
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd(),
  );
}

async function listDesktops(
  ops: DesktopOps,
  log: (l: string) => void,
  json: boolean,
): Promise<void> {
  const [sessions, running] = await Promise.all([ops.sessions(), ops.containers()]);
  const live = new Set(running);
  const known = new Set<string>();
  const rows: string[][] = [['session', 'state', 'runs', 'steps', 'last activity']];
  for (const s of sessions) known.add(ops.containerName(s.sessionId));
  if (json) {
    log(
      JSON.stringify({
        ok: true,
        sessions: sessions.map((s) => ({
          sessionId: s.sessionId,
          state: live.has(ops.containerName(s.sessionId)) ? 'running' : 'stopped',
          runs: s.runs,
          steps: s.steps,
          lastActivity: new Date(s.lastTs).toISOString(),
        })),
        unrecordedContainers: running.filter((name) => !known.has(name)),
      }),
    );
    return;
  }
  for (const s of sessions) {
    const name = ops.containerName(s.sessionId);
    rows.push([
      s.sessionId,
      live.has(name) ? 'running' : 'stopped',
      String(s.runs),
      String(s.steps),
      ago(s.lastTs, ops.now()),
    ]);
  }
  // A container nothing recorded for (a desktop that never took a step, or whose rows were pruned).
  for (const name of running) {
    if (!known.has(name)) rows.push([`(container ${name})`, 'running', '-', '-', '-']);
  }
  if (rows.length === 1) {
    log('No desktop sessions recorded and no desktop containers running.');
    return;
  }
  for (const line of table(rows)) log(line);
}

async function stopDesktop(
  args: readonly string[],
  ops: DesktopOps,
  log: (l: string) => void,
  json: boolean,
): Promise<void> {
  const session = args[0];
  if (!session || args.length > 1) throw usageError('stop takes exactly one <session>');
  const name = ops.containerName(session);
  if (!(await ops.containers()).includes(name)) {
    throw notFound(
      `no running desktop for session ${session}`,
      'Run `ethos desktop ls` to see running desktops.',
    );
  }
  await ops.removeContainer(name);
  log(
    json
      ? JSON.stringify({ ok: true, stopped: session, container: name })
      : `Stopped the desktop of session ${session} (${name}).`,
  );
}

async function pruneDesktops(
  args: readonly string[],
  ops: DesktopOps,
  log: (l: string) => void,
  json: boolean,
): Promise<void> {
  let ageMs = DEFAULT_RETAIN_DAYS * DAY_MS;
  let label = `${DEFAULT_RETAIN_DAYS}d`;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--older-than') {
      label = args[++i] ?? '';
      ageMs = parseAge(label);
    } else {
      throw usageError(`unknown argument ${args[i]}`);
    }
  }
  const frames = await ops.prune(ops.now() - ageMs);
  log(
    json
      ? JSON.stringify({ ok: true, olderThan: label, frames })
      : `Pruned desktop recordings older than ${label} (${frames} frame${frames === 1 ? '' : 's'}).`,
  );
}

async function replayDesktop(
  args: readonly string[],
  ops: DesktopOps,
  log: (l: string) => void,
  json: boolean,
): Promise<void> {
  let session: string | undefined;
  let run: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--run') {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1) throw usageError('--run must be a positive integer');
      run = n;
    } else if (a?.startsWith('--') || session !== undefined) {
      throw usageError(`unknown argument ${a}`);
    } else {
      session = a;
    }
  }
  if (!session) throw usageError('replay needs a <session>');
  const steps = await ops.steps(session, run);
  if (steps.length === 0) {
    throw notFound(
      run === undefined
        ? `no recorded steps for session ${session}`
        : `no recorded steps for run ${run} of session ${session}`,
      'Run `ethos desktop ls` to see recorded sessions.',
    );
  }
  if (json) {
    log(
      JSON.stringify({
        ok: true,
        session,
        steps: steps.map((s) => ({
          runSeq: s.runSeq,
          step: s.step,
          ts: new Date(s.ts).toISOString(),
          actor: s.actor,
          tool: s.tool,
          effect: s.effect,
          approval: s.approval,
          frame: s.framePath ? ops.framePath(s.framePath) : null,
        })),
      }),
    );
    return;
  }
  let current: number | undefined;
  let block: string[][] = [];
  const flush = (): void => {
    if (block.length > 0) for (const line of table(block)) log(line);
    block = [];
  };
  for (const s of steps) {
    if (s.runSeq !== current) {
      flush();
      if (current !== undefined) log('');
      log(`run ${s.runSeq}`);
      current = s.runSeq;
      block = [['step', 'time (UTC)', 'actor', 'tool', 'effect', 'approval', 'frame']];
    }
    block.push([
      String(s.step),
      stamp(s.ts),
      s.actor,
      s.tool,
      s.effect,
      s.approval,
      s.framePath ? ops.framePath(s.framePath) : '-',
    ]);
  }
  flush();
}

/** The real stores: sessions.db's `desktop_steps`, Storage for frames, the docker host for containers. */
async function openRealOps(): Promise<DesktopOps> {
  const { join } = await import('node:path');
  const { ethosDir } = await import('@ethosagent/config');
  const { containerNameFor, createDesktopRecorder, createDockerDesktopHost, SqliteDesktopSteps } =
    await import('@ethosagent/wiring');
  const { getStorage } = await import('../wiring');
  const dir = ethosDir();
  const steps = new SqliteDesktopSteps(join(dir, 'sessions.db'));
  const host = createDockerDesktopHost({ dockerBin: 'docker' });
  const recorder = createDesktopRecorder({
    store: steps,
    storage: getStorage(),
    rootDir: dir,
    frames: true,
  });
  return {
    sessions: () => steps.listSessions(),
    steps: (sessionId, runSeq) => steps.listSteps(sessionId, runSeq),
    prune: (cutoffMs) => recorder.prune(cutoffMs),
    containers: async () => (await host.listOwned()).map((c) => c.name),
    removeContainer: (name) => host.remove(name),
    containerName: containerNameFor,
    framePath: (relative) => join(dir, relative),
    now: Date.now,
    close: () => steps.close(),
  };
}

export async function runDesktop(
  args: readonly string[],
  deps?: DesktopCommandDeps,
): Promise<void> {
  const sub = args[0];
  const d: DesktopCommandDeps = deps ?? { contextDir: '', run: realRun, log: console.log };
  if (sub === 'build-image') {
    await buildImage(args.slice(1), deps ?? { ...d, contextDir: findContextDir() });
    return;
  }
  if (sub === 'ls' || sub === 'stop' || sub === 'prune' || sub === 'replay') {
    const ops = await (d.openOps ?? openRealOps)();
    try {
      const { json, args: rest } = splitJson(args.slice(1));
      if (sub === 'ls') {
        if (rest.length > 0) throw usageError(`unknown argument ${rest[0]}`);
        await listDesktops(ops, d.log, json);
      } else if (sub === 'stop') await stopDesktop(rest, ops, d.log, json);
      else if (sub === 'prune') await pruneDesktops(rest, ops, d.log, json);
      else await replayDesktop(rest, ops, d.log, json);
    } finally {
      ops.close();
    }
    return;
  }
  throw usageError(sub ? `unknown subcommand ${sub}` : 'a subcommand is required');
}
