import type { ClarifyBridge } from '@ethosagent/core';
import { ClarifyTimedOutNoDefaultError } from '@ethosagent/core';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { ClarifyRequestInput, ClarifyResponse, Tool, ToolResult } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createDesktopSessionManager } from '../manager';
import { createDesktopRecorder } from '../recorder';
import { createDesktopTools } from '../tools/index';
import { FakeHost, MemoryStepStore, makeCtx } from './helpers/rig';

// A bridge whose `request()` stays pending until the test settles it, so the lock can be observed
// WHILE the agent waits. Mirrors the real bridge: an aborted turn resolves as `cancel`, and
// `respond()` settles the pending request (or reports `not_answerable` when told to).
function makeBridge(opts: { refuseUser?: boolean } = {}) {
  const captured: ClarifyRequestInput[] = [];
  const responses: ClarifyResponse[] = [];
  let deferred: { resolve: (r: ClarifyResponse) => void; reject: (e: Error) => void } | undefined;
  const bridge = {
    request: (input: ClarifyRequestInput) => {
      captured.push(input);
      input.onRequestId?.('r1');
      return new Promise<ClarifyResponse>((resolve, reject) => {
        deferred = { resolve, reject };
        input.abortSignal?.addEventListener('abort', () =>
          resolve({ requestId: 'r1', answer: '', source: 'cancel' }),
        );
      });
    },
    respond: async (r: ClarifyResponse) => {
      responses.push(r);
      if (opts.refuseUser && r.source === 'user') {
        return { resolved: false as const, reason: 'not_answerable' as const };
      }
      deferred?.resolve({ requestId: r.requestId, answer: r.answer, source: r.source });
      return { resolved: true as const };
    },
  } as unknown as ClarifyBridge;
  return {
    bridge,
    captured,
    responses,
    settle: () => {
      if (!deferred) throw new Error('bridge.request was never called');
      return deferred;
    },
  };
}

function setup(bridgeOpts: { refuseUser?: boolean } = {}) {
  const host = new FakeHost();
  const manager = createDesktopSessionManager({
    host,
    image: `x@sha256:${'a'.repeat(64)}`,
    variant: 'base',
    resolution: { width: 1280, height: 800 },
    network: 'none',
    limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
    idleTimeoutMin: 20,
    maxStepsPerRun: 80,
    maxRunMinutes: 30,
    takeoverWaitMs: 5000,
  });
  const store = new MemoryStepStore();
  const recorder = createDesktopRecorder({
    store,
    storage: new InMemoryStorage(),
    rootDir: '/data',
    frames: true,
  });
  const b = makeBridge(bridgeOpts);
  const tools = createDesktopTools({
    manager,
    recorder,
    clarifyBridge: b.bridge,
    settle: { pollMs: 100, maxMs: 2000 },
  });
  const tool = tools.find((t): t is Tool => t.name === 'desktop_request_takeover');
  if (!tool) throw new Error('desktop_request_takeover was not registered');
  const run = (args: unknown, ctx = makeCtx()): Promise<ToolResult> => tool.execute(args, ctx);
  return { host, manager, store, tools, tool, run, ...b };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('desktop_request_takeover', () => {
  it('is registered only when a clarify bridge is given, in toolset desktop', () => {
    const { tools, tool } = setup();
    expect(tool.toolset).toBe('desktop');
    const bare = createDesktopTools({
      manager: setup().manager,
      settle: { pollMs: 100, maxMs: 2000 },
    });
    expect(bare.map((t) => t.name)).not.toContain('desktop_request_takeover');
    expect(tools.map((t) => t.name)).toContain('desktop_request_takeover');
  });

  it('refuses when no desktop is running, and a bad timeout or blank reason', async () => {
    const { run, manager } = setup();
    const none = await run({ reason: 'sign in' });
    expect(none).toMatchObject({ ok: false, code: 'not_available' });
    await manager.ensure('s1');
    expect(await run({ reason: '   ' })).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(await run({ reason: 'x', timeoutS: 901 })).toMatchObject({
      ok: false,
      code: 'input_invalid',
    });
  });

  it('fires a desktop_takeover clarify with meta.sessionId, and the lock stays with the agent until Take over', async () => {
    const { run, manager, captured } = setup();
    await manager.ensure('s1');
    const pending = run({ reason: 'sign in to the portal', timeoutS: 30 });
    await tick();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      kind: 'desktop_takeover',
      meta: { sessionId: 's1' },
      sessionId: 's1',
      timeoutMs: 30_000,
    });
    expect(captured[0]?.question).toContain('sign in to the portal');
    // Requesting does not lock: only the person pressing Take over does.
    expect(manager.lockState('s1')).toBe('idle');
    await manager.takeover('s1', 'v1');
    expect(manager.lockState('s1')).toBe('human:v1');
    manager.handback('s1', 'v1');
    const result = await pending;
    expect(result.ok).toBe(true);
  });

  it('RESOLVE: a hand-back in the desktop view settles the clarify and returns what the person did plus a fresh frame', async () => {
    const { run, manager, responses, host, store } = setup();
    await manager.ensure('s1');
    const pending = run({ reason: 'sign in' });
    await tick();
    await manager.takeover('s1', 'v1');
    manager.handback('s1', 'v1');
    const result = await pending;
    expect(responses).toEqual([{ requestId: 'r1', answer: 'handed back', source: 'user' }]);
    expect(manager.lockState('s1')).not.toMatch(/^human:/);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toContain('handed the desktop back');
    expect(result.value).toContain('A person controlled the desktop from');
    expect(result.images).toHaveLength(1);
    expect(host.ops.filter((o) => o.op === 'screenshot')).toHaveLength(1);
    const rows = store.rows.filter((r) => r.tool === 'desktop_request_takeover');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.argsJson).toContain('handed_back');
  });

  it('RESOLVE on a surface that cannot answer a takeover: falls back to cancel and still reports a hand-back', async () => {
    const { run, manager, responses } = setup({ refuseUser: true });
    await manager.ensure('s1');
    const pending = run({ reason: 'sign in' });
    await tick();
    await manager.takeover('s1', 'v1');
    manager.handback('s1', 'v1');
    const result = await pending;
    expect(responses.map((r) => r.source)).toEqual(['user', 'cancel']);
    expect(result.ok && result.value).toContain('handed the desktop back');
  });

  it('ANSWER: the clarify is answered while the person still holds the lock, and the lock is cleared', async () => {
    const { run, manager, settle } = setup();
    await manager.ensure('s1');
    const pending = run({ reason: 'sign in' });
    await tick();
    await manager.takeover('s1', 'v1');
    settle().resolve({ requestId: 'r1', answer: 'done', source: 'user' });
    const result = await pending;
    expect(manager.lockState('s1')).not.toMatch(/^human:/);
    expect(result.ok).toBe(true);
  });

  it('TIMEOUT: no one answers, the lock the person held is cleared and the call fails with the window', async () => {
    const { run, manager, settle } = setup();
    await manager.ensure('s1');
    const pending = run({ reason: 'sign in', timeoutS: 30 });
    await tick();
    await manager.takeover('s1', 'v1');
    settle().reject(new ClarifyTimedOutNoDefaultError());
    const result = await pending;
    expect(manager.lockState('s1')).not.toMatch(/^human:/);
    expect(result).toMatchObject({ ok: false, code: 'execution_failed' });
    if (!result.ok) expect(result.error).toContain('30s');
  });

  it('ABORT: an aborted turn cancels the request and clears the lock', async () => {
    const { run, manager } = setup();
    await manager.ensure('s1');
    const ac = new AbortController();
    const pending = run({ reason: 'sign in' }, makeCtx({ abortSignal: ac.signal }));
    await tick();
    await manager.takeover('s1', 'v1');
    ac.abort();
    const result = await pending;
    expect(manager.lockState('s1')).not.toMatch(/^human:/);
    expect(result).toMatchObject({ ok: false, code: 'execution_failed' });
  });

  it('SESSION STOP: stopping the desktop while the person holds it clears the lock and ends the call without restarting one', async () => {
    const { run, manager, host } = setup();
    await manager.ensure('s1');
    const pending = run({ reason: 'sign in' });
    await tick();
    await manager.takeover('s1', 'v1');
    await manager.stopSession('s1');
    const result = await pending;
    expect(manager.has('s1')).toBe(false);
    expect(host.ops.filter((o) => o.op === 'hello')).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, code: 'not_available' });
    if (!result.ok) expect(result.error).toContain('ended');
  });
});
