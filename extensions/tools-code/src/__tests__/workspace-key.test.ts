// Plan 08 Task 0.12 (plan 07 Task 1.3): `run_code`, `run_tests` and `lint`
// name the cloud workspace a routed command belongs to (`deriveWorkspaceKey`),
// so a goal's attempts share one sandbox. Only the sandbox backend reads it.

import { ScopedProcessImpl } from '@ethosagent/core';
import type { ExecChunk, ExecOpts, ExecutionBackend } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createCodeTools } from '../index';

const ctx = {
  sessionId: 'test',
  sessionKey: 'goal:g1:attempt-1',
  platform: 'cli',
  workingDir: '/tmp',
  currentTurn: 1,
  messageCount: 1,
  abortSignal: new AbortController().signal,
  emit: () => {},
  resultBudgetChars: 80_000,
  scopedProcess: new ScopedProcessImpl(new Set(['*'])),
};

function recordingBackend(): ExecutionBackend & { seen: ExecOpts[] } {
  const seen: ExecOpts[] = [];
  return {
    name: 'sandbox',
    isRemote: () => true,
    seen,
    isAvailable: () => Promise.resolve(true),
    exec(_cmd: string, opts: ExecOpts): AsyncIterable<ExecChunk> {
      seen.push(opts);
      return (async function* (): AsyncIterable<ExecChunk> {
        yield { stream: 'stdout', data: 'ok' };
        yield { stream: 'exit', code: 0 };
      })();
    },
    spawnSession: (personalityId: string) => ({
      personalityId,
      exec: () => (async function* (): AsyncIterable<ExecChunk> {})(),
      dispose: () => Promise.resolve(),
    }),
    mountsFor: () => [],
    dispose: () => Promise.resolve(),
  };
}

describe('code tools workspaceKey', () => {
  it('run_code, run_tests and lint pass goal:<id> for a goal attempt session', async () => {
    const backend = recordingBackend();
    const [runCode, runTests, lint] = createCodeTools({ backend });
    expect((await runCode.execute({ runtime: 'python', code: 'print(1)' }, ctx)).ok).toBe(true);
    expect((await runTests.execute({}, ctx)).ok).toBe(true);
    expect((await lint.execute({}, ctx)).ok).toBe(true);
    expect(backend.seen.map((o) => o.workspaceKey)).toEqual(['goal:g1', 'goal:g1', 'goal:g1']);
  });

  it('never sends the host working directory to a cloud sandbox', async () => {
    const backend = recordingBackend();
    const [runCode, runTests] = createCodeTools({ backend });
    await runCode.execute({ runtime: 'python', code: 'print(1)' }, ctx);
    await runTests.execute({}, ctx);
    expect(backend.seen.map((o) => o.cwd)).toEqual([undefined, undefined]);
  });
});
