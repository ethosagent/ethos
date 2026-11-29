// Plan 08 Task 0.12 (plan 07 Task 1.3): `run_code`, `run_tests` and `lint`
// name the cloud workspace a routed command belongs to (`deriveWorkspaceKey`),
// so a goal's attempts share one sandbox. Only the sandbox backend reads it.

import { ScopedProcessImpl } from '@ethosagent/core';
import type { ExecChunk, ExecOpts, ExecutionBackend, ScriptToolsApi } from '@ethosagent/types';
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

function recordingBackend(
  isRemote: (key: string | undefined) => boolean = () => true,
): ExecutionBackend & { seen: ExecOpts[]; cmds: string[] } {
  const seen: ExecOpts[] = [];
  const cmds: string[] = [];
  return {
    name: 'sandbox',
    isRemote,
    seen,
    cmds,
    isAvailable: () => Promise.resolve(true),
    exec(cmd: string, opts: ExecOpts): AsyncIterable<ExecChunk> {
      seen.push(opts);
      cmds.push(cmd);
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

// Remote-ness is the backend's answer for this exec's key (`ExecutionBackend.isRemote`), not
// its name: a cloud sandbox has no framed RPC channel, so run_code must not pick the shim.
describe('run_code remote-ness follows backend.isRemote(workspaceKey)', () => {
  const scriptTools: ScriptToolsApi = {
    callableTools: () => [],
    startExecution: () => ({ call: async () => ({ ok: true, value: '' }) }),
  };

  it('runs unframed on a remote sandbox backend even when the tool API is wired', async () => {
    const backend = recordingBackend();
    const [runCode] = createCodeTools({ backend });
    await runCode.execute({ runtime: 'python', code: 'print(1)' }, { ...ctx, scriptTools });
    expect(backend.cmds).toEqual(['python3 -']);
    expect(backend.seen[0]?.rpc).toBeUndefined();
  });

  it('asks isRemote with the exec key: a key routed to the host-side backend stays framed', async () => {
    const asked: Array<string | undefined> = [];
    const backend = recordingBackend((key) => {
      asked.push(key);
      return key?.startsWith('goal:') === true;
    });
    const [runCode] = createCodeTools({ backend });
    await runCode.execute(
      { runtime: 'python', code: 'print(1)' },
      { ...ctx, sessionKey: 'cli:chat', scriptTools },
    );
    expect(asked).toContain('session:cli:chat');
    expect(backend.seen[0]?.rpc).toBeDefined();
  });
});
