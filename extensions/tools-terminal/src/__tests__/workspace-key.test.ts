// Plan 08 Task 0.12 (plan 07 Task 1.3): a routed `terminal` command names the
// cloud workspace it belongs to (`deriveWorkspaceKey`), so a goal's attempts
// share one sandbox. Only the sandbox backend reads `workspaceKey`.

import { ScopedProcessImpl } from '@ethosagent/core';
import type { ExecChunk, ExecOpts, ExecutionBackend } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createTerminalTools } from '../index';

const ctx = {
  sessionId: 'test',
  sessionKey: 'cli:test',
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

describe('terminal workspaceKey', () => {
  it('passes goal:<id> for a goal attempt session and session:<key> otherwise', async () => {
    const backend = recordingBackend();
    const [tool] = createTerminalTools({ backend });
    await tool.execute({ command: 'true' }, { ...ctx, sessionKey: 'goal:g1:attempt-1' });
    await tool.execute({ command: 'true' }, ctx);
    expect(backend.seen.map((o) => o.workspaceKey)).toEqual(['goal:g1', 'session:cli:test']);
  });

  it('a background job turn (ToolContext.jobId) lands in job:<id>; an eval turn in its eval: key (Task 1.5)', async () => {
    const backend = recordingBackend();
    const [tool] = createTerminalTools({ backend });
    await tool.execute({ command: 'true' }, { ...ctx, sessionKey: 'job-session:x', jobId: 'j42' });
    await tool.execute({ command: 'true' }, { ...ctx, sessionKey: 'eval:r1:engineer:t1' });
    expect(backend.seen.map((o) => o.workspaceKey)).toEqual(['job:j42', 'eval:r1:engineer:t1']);
  });

  it('never sends the host working directory to a cloud sandbox (an explicit cwd still passes)', async () => {
    const backend = recordingBackend();
    const [tool] = createTerminalTools({ backend });
    await tool.execute({ command: 'true' }, ctx);
    await tool.execute({ command: 'true', cwd: '/workspace' }, ctx);
    expect(backend.seen.map((o) => o.cwd)).toEqual([undefined, '/workspace']);
  });
});
