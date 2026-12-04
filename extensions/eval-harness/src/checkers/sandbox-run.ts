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

export function isDaemonInfraFailure(stderr: string, extra = ''): boolean {
  const hay = `${stderr}\n${extra}`;
  if (hay.includes('Docker not available')) return true;
  if (hay.includes('Cannot connect to the Docker daemon')) return true;
  if (/error response from daemon/i.test(hay)) return true;
  if (/pull access denied|image pull|failed to pull/i.test(hay)) return true;
  if (hay.includes('connection timed out') && !isCheckerCommandTimeout(hay)) return true;
  return false;
}

export function classifySandboxOutcome(
  stderr: string,
  message: string,
): { timedOut: boolean; infra: boolean } {
  if (isCheckerCommandTimeout(message)) {
    return { timedOut: true, infra: false };
  }
  if (isDaemonInfraFailure(stderr, message)) {
    return { timedOut: false, infra: true };
  }
  return { timedOut: false, infra: false };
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
    const result = await ctx.sandbox.run(ctx.image, cmd, checkerRunOptions(ctx, timeoutMs));
    const { timedOut, infra } = classifySandboxOutcome(result.stderr, result.stderr);
    if (infra) {
      return { ...result, timedOut, infra: true };
    }
    if (result.exitCode !== 0 && isDaemonInfraFailure(result.stderr)) {
      return { ...result, timedOut: false, infra: true };
    }
    return { ...result, timedOut, infra: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const { timedOut, infra } = classifySandboxOutcome('', message);
    return {
      exitCode: 1,
      stdout: '',
      stderr: message,
      timedOut,
      infra,
    };
  }
}
