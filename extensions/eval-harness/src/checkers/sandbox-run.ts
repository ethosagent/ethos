import type { RunOptions } from '@ethosagent/sandbox-docker';
import type { CheckerContext } from './types';

/** D10: checker containers get `ceiling = 3 × task spec`, capped by these host limits. */
export const CHECKER_RESOURCE_MULTIPLIER = 3;
export const CHECKER_MEMORY_MB_CAP = 8192;
export const CHECKER_CPU_CAP = 4;

export function ceilingOf(spec: number | undefined, cap: number): number | undefined {
  if (spec === undefined || !Number.isFinite(spec) || spec <= 0) return undefined;
  return Math.min(spec * CHECKER_RESOURCE_MULTIPLIER, cap);
}

export function checkerRunOptions(ctx: CheckerContext, timeoutMs: number): RunOptions {
  const memoryMb = ceilingOf(ctx.memoryMb, CHECKER_MEMORY_MB_CAP);
  const cpu = ceilingOf(ctx.cpu, CHECKER_CPU_CAP);
  return {
    mounts: [
      { hostPath: ctx.workspaceDir, containerPath: '/workspace', mode: 'ro' },
      { hostPath: ctx.checkerDir, containerPath: '/checker', mode: 'ro' },
    ],
    workdir: '/workspace',
    networkMode: 'none',
    requireDigest: true,
    timeoutMs,
    signal: ctx.signal,
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(cpu !== undefined ? { cpu } : {}),
  };
}

/** The one `checker/` token rule: a bare token at line start or after whitespace. Group 1 is the lead. */
const CHECKER_TOKEN = String.raw`(^|\s)checker\/`;

/** Rewrites only a bare `checker/` token (see `CHECKER_TOKEN`) to `/checker/`. */
export function containerCommandLine(run: string): string {
  return run.replace(new RegExp(CHECKER_TOKEN, 'g'), '$1/checker/');
}

/** The `<path>` of every `checker/<path>` token in a run line, matched exactly as `containerCommandLine` rewrites. */
export function checkerRefs(run: string): string[] {
  const refs = new RegExp(`${CHECKER_TOKEN}([^\\s'";&|()<>]+)`, 'g');
  return [...run.matchAll(refs)].map((m) => m[2] ?? '');
}

const CHECKER_COMMAND_TIMEOUT = /^Docker command timed out after /i;

export function isCheckerCommandTimeout(message: string): boolean {
  return CHECKER_COMMAND_TIMEOUT.test(message);
}

/**
 * `docker run`'s own exit codes: 125 the daemon or the run failed (pull,
 * missing digest), 126 the command cannot be invoked, 127 not found.
 */
const DOCKER_CLI_EXIT_CODES: ReadonlySet<number> = new Set([125, 126, 127]);

/**
 * The checker argv wrapped so the container itself never exits 125–127 (they
 * become 1). Any 125–127 `docker run` returns is then docker's own, and agent
 * code in the workspace cannot forge one (final review round 2, I2).
 */
export function guardedCheckerArgv(cmd: readonly string[]): string[] {
  return [
    'sh',
    '-c',
    '"$@"; c=$?; case $c in 125|126|127) exit 1;; esac; exit $c',
    'checker',
    ...cmd,
  ];
}

/** Whether a finished `docker run` failed in docker, not in the container (see `guardedCheckerArgv`). */
export function isDockerLayerFailure(result: { exitCode: number }): boolean {
  return DOCKER_CLI_EXIT_CODES.has(result.exitCode);
}

export async function runInCheckerSandbox(
  ctx: CheckerContext,
  cmd: string[],
  timeoutMs: number,
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  infra: boolean;
}> {
  if (!ctx.sandbox.isAvailable()) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Docker not available',
      timedOut: false,
      infra: true,
    };
  }
  try {
    const result = await ctx.sandbox.run(
      ctx.image,
      guardedCheckerArgv(cmd),
      checkerRunOptions(ctx, timeoutMs),
    );
    // The container's stderr and exit code are the agent's to shape, so only
    // docker's own exit codes make infra (final review I2).
    return { ...result, timedOut: false, infra: isDockerLayerFailure(result) };
  } catch (err) {
    // A throw is the docker CLI layer (spawn ENOENT, a refused run, a CLI killed
    // by a signal), never the container; the sandbox's own timeout stays a timeout.
    const message = err instanceof Error ? err.message : String(err);
    const timedOut = isCheckerCommandTimeout(message);
    return {
      exitCode: 1,
      stdout: '',
      stderr: message,
      timedOut,
      infra: !timedOut,
    };
  }
}
