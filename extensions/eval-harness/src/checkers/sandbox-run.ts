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

export function sandboxUnavailable(stderr: string): boolean {
  return stderr.includes('Docker not available');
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
    if (sandboxUnavailable(result.stderr)) {
      return { ...result, timedOut: false, infra: true };
    }
    return { ...result, timedOut: false, infra: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const timedOut = message.includes('timed out');
    return {
      exitCode: 1,
      stdout: '',
      stderr: message,
      timedOut,
      infra: !timedOut,
    };
  }
}
