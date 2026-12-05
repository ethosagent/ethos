import type { ExecResult } from '@ethosagent/sandbox-docker';
import type { CheckerContext } from '../checkers';

export const noopSignal = new AbortController().signal;

export function baseCtx(overrides: Partial<CheckerContext> = {}): CheckerContext {
  return {
    workspaceDir: '/tmp/ws',
    checkerDir: '/tmp/chk',
    finalText: '',
    toolCalls: [],
    sandbox: {
      isAvailable: () => true,
      run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    agentModel: 'gpt-test',
    image: `busybox@sha256:${'b'.repeat(64)}`,
    signal: noopSignal,
    ...overrides,
  };
}

export function stubSandbox(
  run: (image: string, cmd: string[]) => Promise<ExecResult>,
  isAvailable = () => true,
) {
  return { isAvailable, run };
}
