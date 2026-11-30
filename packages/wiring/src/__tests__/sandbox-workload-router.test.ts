// Plan 08 S8 — on a sandbox posture, a workload kind that is listed reaches the
// sandbox; any other kind runs on the personality's normal backend, and a
// normal posture that cannot run (refused, or the host) stays refused.
import { createCodeTools } from '@ethosagent/tools-code';
import { createTerminalTools } from '@ethosagent/tools-terminal';
import type { ExecChunk, ExecOpts, ExecutionBackend } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createWorkloadRoutedBackend, sandboxRouteBackend } from '../sandbox-workload-router';

function recorder(name: string, remote = false) {
  const keys: Array<string | undefined> = [];
  const cwds: Array<string | undefined> = [];
  let disposed = 0;
  const backend = {
    name,
    ...(remote ? { isRemote: () => true } : {}),
    isAvailable: async () => true,
    exec(_cmd: string, o: ExecOpts): AsyncIterable<ExecChunk> {
      keys.push(o.workspaceKey);
      cwds.push(o.cwd);
      return (async function* () {
        yield { stream: 'exit', code: 0 } as const;
      })();
    },
    spawnSession: () => ({}) as never,
    mountsFor: () => [],
    dispose: async () => {
      disposed++;
    },
    attest: () => ({}) as never,
  } as unknown as ExecutionBackend;
  return { backend, keys, cwds, disposed: () => disposed };
}

async function drain(it: AsyncIterable<ExecChunk>) {
  for await (const _ of it) void _;
}

describe('createWorkloadRoutedBackend', () => {
  it("workloads ['goals']: goal: reaches the sandbox, session: the normal backend", async () => {
    const sandbox = recorder('sandbox');
    const normal = recorder('docker');
    const routed = createWorkloadRoutedBackend({
      sandbox: sandbox.backend,
      normal: normal.backend,
      normalRefusal: 'unused',
      workloads: ['goals'],
    });
    await drain(routed.exec('echo', { workspaceKey: 'goal:g1' }));
    await drain(routed.exec('echo', { workspaceKey: 'session:cli:1' }));
    expect(sandbox.keys).toEqual(['goal:g1']);
    expect(normal.keys).toEqual(['session:cli:1']);
  });

  it('a refused normal posture stays refused: nothing runs, nowhere', async () => {
    const sandbox = recorder('sandbox');
    const routed = createWorkloadRoutedBackend({
      sandbox: sandbox.backend,
      normal: undefined,
      normalRefusal: 'execution refused: normal posture would run on the host',
      workloads: ['goals'],
    });
    await expect(drain(routed.exec('echo', { workspaceKey: 'session:x' }))).rejects.toThrow(
      /would run on the host/,
    );
    expect(sandbox.keys).toEqual([]);
  });

  it('dispose releases nothing: the routing owns both backends', async () => {
    const sandbox = recorder('sandbox');
    const normal = recorder('docker');
    const routed = createWorkloadRoutedBackend({
      sandbox: sandbox.backend,
      normal: normal.backend,
      normalRefusal: '',
      workloads: ['goals'],
    });
    await routed.dispose();
    expect(sandbox.disposed()).toBe(0);
    expect(normal.disposed()).toBe(0);
  });
});

describe('remote-ness follows the backend the exec is routed to', () => {
  const ctx = (sessionKey: string) =>
    ({
      sessionId: 's',
      sessionKey,
      platform: 'cli',
      workingDir: '/host/project',
      currentTurn: 1,
      messageCount: 1,
      abortSignal: new AbortController().signal,
      emit: () => {},
      resultBudgetChars: 80_000,
    }) as never;

  it('a goal key on a sandbox posture sends no cwd; a session key routed to docker keeps it', async () => {
    const sandbox = recorder('sandbox', true);
    const normal = recorder('docker');
    const backend = createWorkloadRoutedBackend({
      sandbox: sandbox.backend,
      normal: normal.backend,
      normalRefusal: 'unused',
      workloads: ['goals'],
    });
    expect(backend.isRemote?.('goal:g1')).toBe(true);
    expect(backend.isRemote?.('session:cli:1')).toBe(false);
    const [terminal] = createTerminalTools({ backend });
    const runTests = createCodeTools({ backend })[1];
    for (const tool of [terminal, runTests]) {
      await tool?.execute({ command: 'true' }, ctx('goal:g1:attempt-1'));
      await tool?.execute({ command: 'true' }, ctx('cli:1'));
    }
    expect(sandbox.cwds).toEqual([undefined, undefined]);
    expect(normal.cwds).toEqual(['/host/project', '/host/project']);
  });
});

describe('sandboxRouteBackend — a normal backend that fails to build', () => {
  it('refuses a non-goal exec naming the build error, not the generic sentence', async () => {
    const sandbox = recorder('sandbox', true);
    const runtime = { backendFor: async () => sandbox.backend, workloads: ['goals'] } as never;
    const posture = { backend: 'sandbox', sandboxProvider: 'fake', mounts: [] } as never;
    const routed = await sandboxRouteBackend(
      runtime,
      posture,
      () =>
        Promise.reject(new Error('execution backend "docker" could not be resolved: daemon down')),
      new Map(),
    );
    if (!routed) throw new Error('no routed backend');
    await expect(drain(routed.exec('echo', { workspaceKey: 'session:x' }))).rejects.toThrow(
      /daemon down/,
    );
    await drain(routed.exec('echo', { workspaceKey: 'goal:g1' }));
    expect(sandbox.keys).toEqual(['goal:g1']);
  });
});

describe('sandboxRouteBackend — execution.sandbox.workloads (Task 1.4)', () => {
  it.each([
    [['chat'], ['session:cli:1'], ['goal:g1', 'eval:r1:t1', 'job:j1']],
    [['goals', 'evals', 'jobs', 'chat'], ['goal:g1', 'eval:r1:t1', 'job:j1', 'session:cli:1'], []],
    [
      ['evals', 'jobs'],
      ['eval:r1:t1', 'job:j1'],
      ['goal:g1', 'session:cli:1'],
    ],
  ])(
    'workloads %j: the runtime list routes, not a constant',
    async (workloads, inBox, normalKeys) => {
      const sandbox = recorder('sandbox', true);
      const normal = recorder('docker');
      const runtime = { backendFor: async () => sandbox.backend, workloads } as never;
      const posture = { backend: 'sandbox', sandboxProvider: 'fake', mounts: [] } as never;
      const routed = await sandboxRouteBackend(
        runtime,
        posture,
        async () => normal.backend,
        new Map(),
      );
      if (!routed) throw new Error('no routed backend');
      for (const key of ['goal:g1', 'eval:r1:t1', 'job:j1', 'session:cli:1']) {
        await drain(routed.exec('echo', { workspaceKey: key }));
      }
      expect(sandbox.keys).toEqual(inBox);
      expect(normal.keys).toEqual(normalKeys);
    },
  );
});
