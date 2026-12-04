import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import { DesktopError } from '../errors';
import { containerNameFor } from '../host/docker-host';
import type {
  DesktopChannel,
  DesktopHandle,
  DesktopHost,
  DesktopOp,
  DesktopStartSpec,
  OwnedContainer,
} from '../host/types';
import { createDesktopSessionManager, type DesktopManagerOptions } from '../manager';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown): string | undefined =>
  e instanceof DesktopError ? e.desktopCode : undefined;

class FakeHost implements DesktopHost {
  readonly kind = 'fake';
  starts: DesktopStartSpec[] = [];
  stopped: string[] = [];
  removed: string[] = [];
  owned: OwnedContainer[] = [];
  stopDelayMs = 0;
  proxyOpen?: (req: { host: string; port: number; streamId: number }) => void;
  events: string[] = [];
  startDelayMs = 0;
  failStart = false;
  ops: DesktopOp[] = [];
  closeChannelOnNext = false;

  async start(spec: DesktopStartSpec): Promise<DesktopHandle> {
    this.starts.push(spec);
    this.events.push(`start:${spec.sessionKey}`);
    if (this.startDelayMs) await sleep(this.startDelayMs);
    if (this.failStart) throw new DesktopError('host_failed', 'boom');
    const id = `ctr-${spec.sessionKey}`;
    const host = this;
    const channel: DesktopChannel = {
      async request<T>(op: DesktopOp): Promise<T> {
        host.ops.push(op);
        if (host.closeChannelOnNext) {
          throw new DesktopError('channel_closed', 'gone');
        }
        const reply: unknown =
          op.op === 'hello'
            ? { ok: true, v: 1, screen: { width: 1280, height: 800 }, eval: false }
            : op.op === 'ocr'
              ? { ok: true, text: 'Send' }
              : op.op === 'active_window'
                ? { ok: true, title: 'Compose' }
                : { ok: true };
        return reply as T;
      },
      onProxyOpen(cb) {
        host.proxyOpen = cb;
      },
      async close() {},
    };
    return {
      id,
      openChannel: async () => channel,
      openVnc: async () => {
        throw new Error('not used');
      },
      stop: async () => {
        if (host.stopDelayMs) await sleep(host.stopDelayMs);
        host.stopped.push(id);
        host.events.push(`stopped:${spec.sessionKey}`);
      },
    };
  }
  async listOwned() {
    return this.owned;
  }
  async remove(name: string) {
    this.removed.push(name);
  }
}

function make(over: Partial<DesktopManagerOptions> = {}) {
  const host = new FakeHost();
  let t = 1_000_000;
  const clock = { advance: (ms: number) => (t += ms) };
  const manager = createDesktopSessionManager({
    host,
    image: `x@sha256:${'a'.repeat(64)}`,
    variant: 'base',
    resolution: { width: 1280, height: 800 },
    network: 'none',
    limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
    idleTimeoutMin: 20,
    maxStepsPerRun: 3,
    maxRunMinutes: 30,
    takeoverWaitMs: 50,
    now: () => t,
    ...over,
  });
  return { host, manager, clock };
}

describe('DesktopSessionManager', () => {
  it('concurrent ensure for one session starts the container once', async () => {
    const { host, manager } = make();
    host.startDelayMs = 20;
    const [a, b, c] = await Promise.all([
      manager.ensure('s1'),
      manager.ensure('s1'),
      manager.ensure('s1'),
    ]);
    expect(host.starts).toHaveLength(1);
    expect(a.containerId).toBe(b.containerId);
    expect(c.geometry.screenW).toBe(1280);
    expect(host.starts[0]).toMatchObject({
      sessionKey: 's1',
      image: expect.stringContaining('@sha256:'),
    });
  });

  it('a failed start is not cached: the next ensure retries', async () => {
    const { host, manager } = make();
    host.failStart = true;
    expect(codeOf(await manager.ensure('s1').catch((e: unknown) => e))).toBe('host_failed');
    host.failStart = false;
    await manager.ensure('s1');
    expect(host.starts).toHaveLength(2);
  });

  it('different sessions get different containers', async () => {
    const { host, manager } = make();
    await manager.ensure('s1');
    await manager.ensure('s2');
    expect(host.starts.map((s) => s.sessionKey)).toEqual(['s1', 's2']);
  });

  it('the step counter is monotonic per run and restarts on a new run', async () => {
    const { manager } = make({ maxStepsPerRun: 10 });
    await manager.ensure('s1');
    const r1 = manager.startRun('s1');
    expect([manager.nextStep('s1'), manager.nextStep('s1')]).toEqual([
      { runSeq: r1.runSeq, step: 1 },
      { runSeq: r1.runSeq, step: 2 },
    ]);
    const r2 = manager.startRun('s1');
    expect(r2.runSeq).toBe(r1.runSeq + 1);
    expect(manager.nextStep('s1')).toEqual({ runSeq: r2.runSeq, step: 1 });
  });

  it('maxStepsPerRun is enforced with not_available', async () => {
    const { manager } = make({ maxStepsPerRun: 2 });
    await manager.ensure('s1');
    manager.startRun('s1');
    manager.nextStep('s1');
    manager.nextStep('s1');
    expect(() => manager.nextStep('s1')).toThrowError(/step budget exhausted/);
    try {
      manager.nextStep('s1');
    } catch (e) {
      expect(codeOf(e)).toBe('not_available');
    }
    manager.startRun('s1');
    expect(manager.nextStep('s1').step).toBe(1);
  });

  it('maxRunMinutes is enforced', async () => {
    const { manager, clock } = make({ maxRunMinutes: 1 });
    await manager.ensure('s1');
    manager.startRun('s1');
    manager.nextStep('s1');
    clock.advance(61_000);
    expect(() => manager.nextStep('s1')).toThrowError(/time budget exhausted/);
  });

  it('the run clock starts at the first step, not at the end of the previous run', async () => {
    const { manager, clock } = make({ maxRunMinutes: 1 });
    await manager.ensure('s1');
    manager.startRun('s1');
    clock.advance(10 * 60_000); // idle between turns
    expect(manager.nextStep('s1').step).toBe(1);
    clock.advance(30_000);
    expect(manager.nextStep('s1').step).toBe(2);
  });

  it('human takeover time is excluded from the run time budget', async () => {
    const { manager, clock } = make({ maxRunMinutes: 1 });
    await manager.ensure('s1');
    manager.nextStep('s1');
    await manager.takeover('s1', 'v1');
    clock.advance(10 * 60_000);
    manager.handback('s1', 'v1');
    clock.advance(30_000);
    expect(manager.nextStep('s1').step).toBe(2);
    clock.advance(40_000);
    expect(() => manager.nextStep('s1')).toThrowError(/time budget exhausted/);
  });

  it('a reopened container seeds runSeq from the recorder so steps never collide', async () => {
    const recorded = new Map([['s1', 4]]);
    const { manager } = make({
      recorder: {
        appendStep: async () => {
          throw new Error('unused');
        },
        listSteps: async () => [],
        latestFramedStep: async () => null,
        readFrame: async () => null,
        maxRunSeq: async (id: string) => recorded.get(id) ?? 0,
      },
    });
    await manager.ensure('s1');
    expect(manager.nextStep('s1')).toEqual({ runSeq: 5, step: 1 });
    await manager.ensure('fresh');
    expect(manager.nextStep('fresh')).toEqual({ runSeq: 1, step: 1 });
  });

  describe('start never replaces a live process desktop (DSK-011)', () => {
    const foreign = `${hostname()}:${process.pid}:1`;

    it('refuses to start over a same-name container a live other process owns', async () => {
      const { host, manager } = make({ isPidAlive: () => true });
      host.owned = [{ name: containerNameFor('s1'), owner: foreign }];
      expect(codeOf(await manager.ensure('s1').catch((e: unknown) => e))).toBe('host_failed');
      expect(host.starts).toHaveLength(0);
    });

    it('replaces the leftover of a dead owner, an unlabelled one, and its own', async () => {
      for (const owned of [
        { name: containerNameFor('s1'), owner: foreign },
        { name: containerNameFor('s1') },
      ]) {
        const { host, manager } = make({ isPidAlive: () => false });
        host.owned = [owned];
        await manager.ensure('s1');
        expect(host.starts).toHaveLength(1);
      }
      const { host, manager } = make({ isPidAlive: () => true, owner: 'me:1:1' });
      host.owned = [{ name: containerNameFor('s1'), owner: 'me:1:1' }];
      await manager.ensure('s1');
      expect(host.starts).toHaveLength(1);
    });
  });

  it('runAgentOp sends ops through the channel under the lock and touches activity', async () => {
    const { host, manager } = make();
    const out = await manager.runAgentOp('s1', async (ops) => ops.request({ op: 'settle' }));
    expect(out).toMatchObject({ ok: true });
    expect(host.ops.map((o) => o.op)).toEqual(['hello', 'settle']);
  });

  it('a closed channel drops the session so the next call starts a fresh container', async () => {
    const { host, manager } = make();
    await manager.ensure('s1');
    host.closeChannelOnNext = true;
    const err = await manager
      .runAgentOp('s1', async (ops) => ops.request({ op: 'settle' }))
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('channel_closed');
    expect(host.stopped).toEqual(['ctr-s1']);
    host.closeChannelOnNext = false;
    await manager.ensure('s1');
    expect(host.starts).toHaveLength(2);
  });

  it('the idle sweeper stops sessions idle past idleTimeoutMin, but not while a human holds the lock', async () => {
    const { host, manager, clock } = make({ idleTimeoutMin: 20 });
    await manager.ensure('idle');
    await manager.ensure('human');
    await manager.takeover('human', 'v1');
    clock.advance(19 * 60_000);
    expect(await manager.sweepIdle()).toEqual([]);
    clock.advance(2 * 60_000);
    expect(await manager.sweepIdle()).toEqual(['idle']);
    expect(host.stopped).toEqual(['ctr-idle']);
    expect(manager.has('human')).toBe(true);
    manager.handback('human', 'v1');
    clock.advance(21 * 60_000);
    expect(await manager.sweepIdle()).toEqual(['human']);
  });

  it('disposeAll stops every container', async () => {
    const { host, manager } = make();
    await manager.ensure('s1');
    await manager.ensure('s2');
    await manager.disposeAll();
    expect(host.stopped.sort()).toEqual(['ctr-s1', 'ctr-s2']);
    expect(manager.has('s1')).toBe(false);
  });

  describe('proxy mode', () => {
    it('starts no relay when the network is none', async () => {
      const { host, manager } = make();
      await manager.ensure('s1');
      expect(host.proxyOpen).toBeUndefined();
    });

    it('with no policy getter a proxy open is refused and reported, and a system step costs no budget', async () => {
      const decisions: string[] = [];
      const { host, manager } = make({
        network: 'proxy',
        maxStepsPerRun: 1,
        onEgressDecision: (id, d) => decisions.push(`${id}:${d.host}:${d.allowed}`),
      });
      await manager.ensure('s1');
      host.proxyOpen?.({ host: 'example.com', port: 443, streamId: 1 });
      await sleep(30);
      expect(decisions).toEqual(['s1:example.com:false']);
      expect(host.ops.some((o) => o.op === 'proxy_refuse')).toBe(true);
      expect(manager.nextSystemStep('s1')).toEqual({ runSeq: 1, step: 1 });
      expect(manager.nextStep('s1')).toEqual({ runSeq: 1, step: 2 });
      expect(() => manager.nextStep('s1')).toThrowError(DesktopError);
    });

    it('reads the personality policy per open', async () => {
      const decisions: string[] = [];
      const { host, manager } = make({
        network: 'proxy',
        networkPolicy: () => ({ allow: ['only.example'] }),
        onEgressDecision: (_id, d) => decisions.push(`${d.host}:${d.allowed}`),
      });
      await manager.ensure('s1');
      host.proxyOpen?.({ host: 'other.example', port: 443, streamId: 1 });
      await sleep(30);
      expect(decisions).toEqual(['other.example:false']);
    });
  });

  describe('risk probe', () => {
    it('returns null for every probe when the session has no desktop, and never starts one', async () => {
      const { host, manager } = make();
      expect(await manager.ocrAround('nope', 10, 10)).toBeNull();
      expect(await manager.activeWindowTitle('nope')).toBeNull();
      expect(manager.isGuarded('nope')).toBe(false);
      expect(host.starts).toHaveLength(0);
    });

    it('ocrAround reads a 320x96 crop centred on the point and clips it at the screen edges', async () => {
      const { host, manager } = make();
      await manager.ensure('s1');
      expect(await manager.ocrAround('s1', 640, 400)).toBe('Send');
      expect(host.ops.at(-1)).toMatchObject({
        op: 'ocr',
        region: { x: 480, y: 352, w: 320, h: 96 },
      });
      await manager.ocrAround('s1', 5, 790);
      expect(host.ops.at(-1)).toMatchObject({ op: 'ocr', region: { x: 0, y: 742, w: 165, h: 58 } });
    });

    it('activeWindowTitle reads the title, and guarded lasts until the next run starts', async () => {
      const { manager } = make();
      await manager.ensure('s1');
      expect(await manager.activeWindowTitle('s1')).toBe('Compose');
      manager.markGuarded('s1');
      expect(manager.isGuarded('s1')).toBe(true);
      manager.endRun('s1');
      expect(manager.isGuarded('s1')).toBe(false);
    });
  });

  describe('reaper', () => {
    const OLD = 1_000_000 - 21 * 60_000;
    const alive = new Set([100]);
    const reaperRig = () =>
      make({ owner: 'me:1:5', isPidAlive: (p) => alive.has(p), idleTimeoutMin: 20 });

    it('removes containers whose owner process is dead and keeps live ones, foreign hosts and young unlabeled ones', async () => {
      const { host, manager } = reaperRig();
      host.owned = [
        { name: 'dead', owner: `${hostname()}:999:1` },
        { name: 'alive', owner: `${hostname()}:100:1` },
        { name: 'other-host', owner: 'elsewhere:999:1' },
        { name: 'mine', owner: 'me:1:5' },
        { name: 'old-unlabeled', createdAtMs: OLD },
        { name: 'young-unlabeled', createdAtMs: 1_000_000 - 60_000 },
        { name: 'unknown-age' },
      ];
      expect(await manager.reapOrphans()).toEqual(['dead', 'old-unlabeled']);
      expect(host.removed).toEqual(['dead', 'old-unlabeled']);
    });

    it('never reaps a live session, a starting one or one that is stopping', async () => {
      const { host, manager } = reaperRig();
      await manager.ensure('s1');
      host.startDelayMs = 30;
      const starting = manager.ensure('s2');
      host.stopDelayMs = 30;
      const stopping = manager.stopSession('s1');
      await sleep(5);
      host.owned = [
        { name: containerNameFor('s2'), owner: `${hostname()}:999:1` },
        { name: 'ctr-s1', createdAtMs: OLD },
      ];
      expect(await manager.reapOrphans()).toEqual([]);
      await Promise.all([starting, stopping]);
    });

    it('passes its owner label to the host on start', async () => {
      const { host, manager } = reaperRig();
      await manager.ensure('s1');
      expect(host.starts[0]?.owner).toBe('me:1:5');
    });
  });

  describe('stop and start race', () => {
    it('ensure waits for the previous container of that name to stop before starting again', async () => {
      const { host, manager } = make();
      await manager.ensure('s1');
      host.stopDelayMs = 30;
      const stopping = manager.stopSession('s1');
      const again = manager.ensure('s1');
      await Promise.all([stopping, again]);
      expect(host.events).toEqual(['start:s1', 'stopped:s1', 'start:s1']);
      expect(manager.has('s1')).toBe(true);
    });

    it('stopSession during a start waits for it, then stops the new container', async () => {
      const { host, manager } = make();
      host.startDelayMs = 30;
      const starting = manager.ensure('s1');
      await manager.stopSession('s1');
      await starting;
      expect(manager.has('s1')).toBe(false);
      expect(host.stopped).toEqual(['ctr-s1']);
    });

    it('a sweep and a stop of one session stop it once', async () => {
      const { host, manager, clock } = make();
      await manager.ensure('s1');
      clock.advance(21 * 60_000);
      host.stopDelayMs = 20;
      await Promise.all([manager.sweepIdle(), manager.stopSession('s1')]);
      expect(host.stopped).toEqual(['ctr-s1']);
    });
  });

  it('takeover and handback go through the session lock and gate agent ops', async () => {
    const { manager } = make();
    await manager.ensure('s1');
    await manager.takeover('s1', 'v1');
    expect(manager.lockState('s1')).toBe('human:v1');
    expect(codeOf(await manager.takeover('s1', 'v2').catch((e: unknown) => e))).toBe('lock_held');
    const waiting = manager.runAgentOp('s1', async () => 'agent ran');
    await sleep(10);
    manager.handback('s1', 'v1');
    await expect(waiting).resolves.toBe('agent ran');
    expect(manager.takeHumanSpan('s1')?.viewerId).toBe('v1');
  });
});
