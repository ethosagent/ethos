import { PassThrough } from 'node:stream';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { DesktopError } from '../errors';
import type { DesktopHandle, DesktopStartSpec } from '../host/types';
import type { LockState } from '../input-lock';
import { createDesktopSessionManager, type DesktopManagerOptions } from '../manager';
import { createDesktopRecorder, framePathFor } from '../recorder';
import { FakeHost, MemoryStepStore } from './helpers/rig';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

class VncHost extends FakeHost {
  vnc: Array<{ id: string; mode: 'view' | 'control'; stream: PassThrough }> = [];
  override async start(spec: DesktopStartSpec): Promise<DesktopHandle> {
    const handle = await super.start(spec);
    return {
      ...handle,
      openVnc: async (mode) => {
        const stream = new PassThrough();
        this.vnc.push({ id: handle.id, mode, stream });
        return stream;
      },
    };
  }
}

function make(over: Partial<DesktopManagerOptions> = {}) {
  const host = new VncHost();
  const store = new MemoryStepStore();
  const storage = new InMemoryStorage();
  let t = 1_000_000;
  const recorder = createDesktopRecorder({
    store,
    storage,
    rootDir: '/data',
    frames: true,
    now: () => t,
  });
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
    takeoverWaitMs: 50,
    recorder,
    now: () => t,
    ...over,
  });
  return {
    host,
    store,
    storage,
    recorder,
    manager,
    registry: manager.viewRegistry(),
    tick: (ms: number) => (t += ms),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('manager.viewRegistry()', () => {
  it('is one object per manager', () => {
    const { manager } = make();
    expect(manager.viewRegistry()).toBe(manager.viewRegistry());
  });

  it('snapshot is undefined without a desktop and describes a running one', async () => {
    const { manager, registry } = make();
    expect(registry.snapshot('s1')).toBeUndefined();
    await manager.ensure('s1');
    expect(registry.snapshot('s1')).toEqual({
      lock: { holder: 'idle' },
      screen: { width: 1280, height: 800 },
      run: null,
      network: 'none',
      guarded: false,
    });
    manager.startRun('s1');
    manager.nextStep('s1');
    manager.markGuarded('s1');
    expect(registry.snapshot('s1')).toMatchObject({
      run: { runSeq: 1, step: 1, maxSteps: 80 },
      guarded: true,
    });
  });

  it('takeover and handback move the lock and record human rows', async () => {
    const { manager, registry, store } = make();
    await manager.ensure('s1');
    const { since } = await registry.takeover('s1', 'v1');
    expect(registry.snapshot('s1')?.lock).toEqual({ holder: 'human', viewerId: 'v1', since });
    registry.handback('s1', 'v1');
    expect(registry.snapshot('s1')?.lock).toEqual({ holder: 'idle' });
    await flush();
    expect(store.rows.map((r) => [r.actor, r.tool, r.effect])).toEqual([
      ['human', 'desktop_takeover', 'none'],
      ['human', 'desktop_handback', 'none'],
    ]);
    expect(store.rows.map((r) => r.step)).toEqual([1, 2]);
    // The viewer id is a capability token: it never reaches the recording.
    expect(JSON.stringify(store.rows)).not.toContain('v1');
  });

  it('a second viewer is refused with lock_held and a stranger cannot hand back', async () => {
    const { manager, registry } = make();
    await manager.ensure('s1');
    await registry.takeover('s1', 'v1');
    const taken = await registry.takeover('s1', 'v2').catch((e: unknown) => e);
    expect(taken instanceof DesktopError && taken.desktopCode).toBe('lock_held');
    expect(() => registry.handback('s1', 'v2')).toThrow(DesktopError);
    expect(registry.snapshot('s1')?.lock).toMatchObject({ holder: 'human', viewerId: 'v1' });
  });

  it('records a handback when the lock is released by the session stopping', async () => {
    const { manager, registry, store } = make();
    await manager.ensure('s1');
    await registry.takeover('s1', 'v1');
    expect(await registry.stop('s1')).toBe(true);
    await flush();
    expect(store.rows.map((r) => r.tool)).toEqual(['desktop_takeover', 'desktop_handback']);
    expect(await registry.stop('s1')).toBe(false);
  });

  it('onLockTransition reports every session and unsubscribes', async () => {
    const { manager, registry } = make();
    const seen: Array<[string, LockState, LockState]> = [];
    const off = registry.onLockTransition((id, from, to) => seen.push([id, from, to]));
    await manager.ensure('s1');
    await registry.takeover('s1', 'v1');
    registry.handback('s1', 'v1');
    expect(seen).toEqual([
      ['s1', 'idle', 'human:v1'],
      ['s1', 'human:v1', 'idle'],
    ]);
    off();
    await registry.takeover('s1', 'v1');
    expect(seen).toHaveLength(2);
  });

  it('a throwing listener does not break the lock or the other listeners', async () => {
    const { manager, registry } = make();
    const seen: string[] = [];
    registry.onLockTransition(() => {
      throw new Error('boom');
    });
    registry.onLockTransition((_id, _from, to) => seen.push(to));
    await manager.ensure('s1');
    await registry.takeover('s1', 'v1');
    expect(seen).toEqual(['human:v1']);
  });

  it('openVnc returns the host stream for the requested mode', async () => {
    const { host, manager, registry } = make();
    await manager.ensure('s1');
    const view = await registry.openVnc('s1', 'view');
    const control = await registry.openVnc('s1', 'control');
    expect(host.vnc.map((v) => v.mode)).toEqual(['view', 'control']);
    expect(view).toBe(host.vnc[0]?.stream);
    expect(control).toBe(host.vnc[1]?.stream);
  });

  it('lists recorded steps and reads frames through the recorder', async () => {
    const { recorder, storage, registry } = make();
    await recorder.appendStep({
      sessionId: 's1',
      runSeq: 1,
      step: 1,
      tool: 'desktop_click',
      args: {},
      effect: 'none',
      guarded: false,
      frame: PNG,
    });
    expect((await registry.listSteps('s1')).map((r) => r.step)).toEqual([1]);
    expect(await registry.readFrame('s1', 1, 1)).toEqual(PNG);
    expect(await registry.readFrame('s1', 1, 2)).toBeNull();
    expect(await storage.exists(`/data/${framePathFor('s1', 1, 1)}`)).toBe(true);
  });

  it('latestFramedStep returns the newest recorded row with a frame', async () => {
    const { recorder, registry } = make();
    const base = {
      sessionId: 's1',
      tool: 'desktop_click',
      args: {},
      effect: 'none',
      guarded: false,
    };
    await recorder.appendStep({ ...base, runSeq: 1, step: 1, frame: PNG });
    await recorder.appendStep({ ...base, runSeq: 1, step: 2, actor: 'system' });
    expect((await registry.latestFramedStep('s1'))?.step).toBe(1);
  });

  it('without a recorder, history is empty and frames are null', async () => {
    const { registry } = make({ recorder: undefined });
    expect(await registry.latestFramedStep('s1')).toBeNull();
    expect(await registry.listSteps('s1')).toEqual([]);
    expect(await registry.readFrame('s1', 1, 1)).toBeNull();
  });
});
