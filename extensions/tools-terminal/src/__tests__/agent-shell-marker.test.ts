import { ScopedProcessImpl } from '@ethosagent/core';
import type {
  ExecChunk,
  ExecOpts,
  ExecutionBackend,
  PersonalityConfig,
  ToolContext,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createTerminalTools, terminalTool } from '../index';

const ctx: ToolContext = {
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

interface FakeBackend extends ExecutionBackend {
  lastOpts?: ExecOpts;
}

function makeBackend(out: string): FakeBackend {
  const be: FakeBackend = {
    name: 'docker',
    isAvailable: () => Promise.resolve(true),
    exec(_cmd: string, opts: ExecOpts): AsyncIterable<ExecChunk> {
      be.lastOpts = opts;
      async function* gen(): AsyncIterable<ExecChunk> {
        yield { stream: 'stdout', data: out };
      }
      return gen();
    },
    spawnSession: (personalityId: string) => ({
      personalityId,
      exec: (cmd: string, opts: ExecOpts = {}) => be.exec(cmd, opts),
      dispose: () => Promise.resolve(),
    }),
    mountsFor: () => [],
    dispose: () => Promise.resolve(),
  };
  return be;
}

describe('terminal agent-shell marker (ETHOS_AGENT_SHELL)', () => {
  it('a host command sees ETHOS_AGENT_SHELL=1', async () => {
    const result = await terminalTool.execute({ command: 'printf "%s" "$ETHOS_AGENT_SHELL"' }, ctx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.startsWith('1')).toBe(true);
  });

  it('a routed local-container exec carries it; a remote backend gets an empty env', async () => {
    const personality = { id: 'p', name: 'p' } as unknown as PersonalityConfig;
    const local = makeBackend('ok');
    await createTerminalTools({ backend: local, personality })[0]?.execute({ command: 'ls' }, ctx);
    expect(local.lastOpts?.env).toEqual({ ETHOS_AGENT_SHELL: '1' });

    const remote = makeBackend('ok');
    remote.isRemote = () => true;
    await createTerminalTools({ backend: remote, personality })[0]?.execute({ command: 'ls' }, ctx);
    expect(remote.lastOpts?.env).toEqual({});
  });
});
