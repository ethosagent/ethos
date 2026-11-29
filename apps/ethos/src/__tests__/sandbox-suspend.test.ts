// Plan 08 Task 0.13 — hibernate before host suspend, and the sandbox busy source.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PauseLifecycle } from '@ethosagent/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HibernateBeforeSuspendPauseLifecycle,
  processSandboxes,
  type SuspendableSandbox,
  sandboxTransitionsSource,
  trackProcessSandbox,
} from '../sandbox-suspend';

function inner() {
  const order: string[] = [];
  const lifecycle: PauseLifecycle = {
    readPauseOffset: vi.fn(async () => ({ pauseDurationMs: 42 })),
    signalReadyToSuspend: vi.fn(async () => {
      order.push('inner-signal');
    }),
  };
  return { lifecycle, order };
}

function sandbox(hibernate: () => Promise<unknown>, transitioning = false): SuspendableSandbox {
  return {
    managers: () => [{ hibernateAll: hibernate } as never],
    transitioning: () => transitioning,
  };
}

afterEach(() => vi.useRealTimers());

describe('HibernateBeforeSuspendPauseLifecycle', () => {
  it('hibernates every box, then signals the inner lifecycle', async () => {
    const { lifecycle, order } = inner();
    const hib = vi.fn(async () => {
      order.push('hibernateAll');
      return { hibernated: ['goal:g1'], pending: [] };
    });
    const d = new HibernateBeforeSuspendPauseLifecycle(lifecycle, () => [sandbox(hib)]);
    await d.signalReadyToSuspend();
    expect(hib).toHaveBeenCalledWith('host-suspend', 60_000);
    expect(order).toEqual(['hibernateAll', 'inner-signal']);
  });

  it('still signals when hibernate hangs past the 60 s budget', async () => {
    vi.useFakeTimers();
    const { lifecycle, order } = inner();
    const d = new HibernateBeforeSuspendPauseLifecycle(lifecycle, () => [
      sandbox(() => new Promise(() => undefined)),
    ]);
    const done = d.signalReadyToSuspend();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    expect(order).toEqual(['inner-signal']);
  });

  it('still signals when hibernate throws', async () => {
    const { lifecycle, order } = inner();
    const errors: unknown[] = [];
    const d = new HibernateBeforeSuspendPauseLifecycle(
      lifecycle,
      () => [sandbox(async () => Promise.reject(new Error('boom')))],
      60_000,
      (e) => errors.push(e),
    );
    await d.signalReadyToSuspend();
    expect(order).toEqual(['inner-signal']);
    expect(errors).toHaveLength(1);
  });

  it('readPauseOffset delegates, and the managed extras pass through', async () => {
    const { lifecycle } = inner();
    const stop = vi.fn();
    const d = new HibernateBeforeSuspendPauseLifecycle(
      Object.assign(lifecycle, { stop, hostSignalAvailable: true }),
      () => [],
    );
    expect(await d.readPauseOffset()).toEqual({ pauseDurationMs: 42 });
    d.stop?.();
    expect(stop).toHaveBeenCalled();
    expect(d.hostSignalAvailable).toBe(true);
  });

  it('serve, gateway and boot run with the sandbox-aware lifecycle', () => {
    for (const f of ['serve', 'gateway', 'boot']) {
      const cmd = readFileSync(join(import.meta.dirname, '..', 'commands', `${f}.ts`), 'utf8');
      expect(cmd, f).toContain('= createSandboxAwarePauseLifecycle(');
      expect(cmd, f).not.toContain('= createPauseLifecycle(');
    }
    const src = readFileSync(join(import.meta.dirname, '..', 'pause-lifecycle.ts'), 'utf8');
    expect(src).toContain(
      'return new HibernateBeforeSuspendPauseLifecycle(createPauseLifecycle(config));',
    );
  });
});

describe('sandbox-transitions busy source', () => {
  it('is busy only while a tracked runtime is transitioning', async () => {
    let moving = false;
    const rt: SuspendableSandbox = { managers: () => [], transitioning: () => moving };
    const release = trackProcessSandbox(rt);
    const source = sandboxTransitionsSource();
    expect(source.name).toBe('sandbox-transitions');
    expect((await source.checkBusy()).busy).toBe(false);
    moving = true;
    expect((await source.checkBusy()).busy).toBe(true);
    release();
    expect(processSandboxes()).not.toContain(rt);
    expect((await source.checkBusy()).busy).toBe(false);
  });

  it('createAgentLoop tracks the loop runtime and releases it on dispose', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'wiring.ts'), 'utf8');
    expect(src).toContain('const release = trackProcessSandbox(result.sandbox);');
    expect(src).toContain('sources.push(sandboxTransitionsSource());');
  });
});
