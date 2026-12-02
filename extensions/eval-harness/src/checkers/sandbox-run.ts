import type { RunOptions } from '@ethosagent/sandbox-docker';
import type { CheckerContext } from './types';

export function checkerRunOptions(ctx: CheckerContext, timeoutMs: number): RunOptions {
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
  };
}

export function containerCommandLine(run: string): string {
  return run.replace(/\bchecker\//g, '/checker/');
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
