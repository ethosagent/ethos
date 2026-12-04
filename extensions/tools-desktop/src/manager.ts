import { hostname } from 'node:os';
import type { NetworkPolicy } from '@ethosagent/safety-network';
import type { Logger } from '@ethosagent/types';
import { createEgressRelay, type EgressRelay } from './egress';
import { DesktopError } from './errors';
import { createScreenGeometry, type ScreenGeometry } from './geometry';
import { containerNameFor } from './host/docker-host';
import type {
  DesktopChannel,
  DesktopHandle,
  DesktopHost,
  DesktopOp,
  DesktopVariant,
} from './host/types';
import { createInputLock, type HumanSpan, type InputLock, type LockState } from './input-lock';
import type { DesktopRecorder } from './recorder';
import type { DesktopLockListener, DesktopLockView, DesktopViewRegistry } from './view-registry';

export interface DesktopManagerOptions {
  host: DesktopHost;
  /** Digest-pinned image ref (desktop.image). */
  image: string;
  variant: DesktopVariant;
  resolution: { width: number; height: number };
  network: 'none' | 'proxy';
  limits: { memoryMb: number; cpus: number; shmMb: number; pids: number };
  idleTimeoutMin: number;
  maxStepsPerRun: number;
  maxRunMinutes: number;
  /** How long an agent call waits out a human holder (desktop.takeover.waitMs). */
  takeoverWaitMs: number;
  eval?: boolean;
  now?: () => number;
  logger?: Logger;
  /** Every lock transition of every session. `onLockTransition()` adds listeners after construction. */
  onLockTransition?: (sessionId: string, from: LockState, to: LockState) => void;
  /**
   * Where a person taking and returning control is recorded (`system`-class rows with
   * `actor: 'human'`, tools `desktop_takeover` / `desktop_handback`), and where the live view reads
   * recorded steps and frames from. Absent: nothing is recorded and the view's history is empty.
   */
  recorder?: Pick<
    DesktopRecorder,
    'appendStep' | 'listSteps' | 'latestFramedStep' | 'readFrame' | 'maxRunSeq'
  >;
  /** Interval for the idle sweeper started by `start()`. Default 60 s. */
  sweepIntervalMs?: number;
  /** This manager's `ethos.owner` label value. Default `<hostname>:<pid>:<startedAt>`. */
  owner?: string;
  /**
   * The network policy of the personality running a session, read on every proxy open (proxy mode
   * only). Injected by wiring because the manager is one per composition root while the policy is
   * per personality (`safety.network`, the same policy `browse_url` uses). Absent in proxy mode
   * the relay refuses every host: a missing policy never widens egress.
   */
  networkPolicy?: (sessionId: string) => NetworkPolicy;
  /** Every proxy allow/refuse of every session, for the recorder and the `no_egress_attempt` verifier. */
  onEgressDecision?: (
    sessionId: string,
    d: { host: string; port: number; allowed: boolean; reason?: string },
  ) => void;
  /** Whether a process on this host is alive. Injected for tests; default is `process.kill(pid, 0)`. */
  isPidAlive?: (pid: number) => boolean;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to another user.
    return typeof e === 'object' && e !== null && Reflect.get(e, 'code') === 'EPERM';
  }
}

/** `<host>:<pid>:<startedAt>` back into its parts; the host may itself contain colons. */
function parseOwner(owner: string): { host: string; pid: number } | undefined {
  const parts = owner.split(':');
  if (parts.length < 3) return undefined;
  const pid = Number(parts[parts.length - 2]);
  if (!Number.isInteger(pid) || pid < 1) return undefined;
  return { host: parts.slice(0, -2).join(':'), pid };
}

export interface SessionInfo {
  sessionId: string;
  containerId: string;
  geometry: ScreenGeometry;
}

export interface SessionOps {
  request<T = Record<string, unknown>>(op: DesktopOp, signal?: AbortSignal): Promise<T>;
  geometry: ScreenGeometry;
}

export interface StepRef {
  runSeq: number;
  step: number;
}

interface Session {
  id: string;
  handle: DesktopHandle;
  channel: DesktopChannel;
  lock: InputLock;
  geometry: ScreenGeometry;
  lastActivity: number;
  runSeq: number;
  step: number;
  /** Steps the agent spent this run; the D19 budget counts these, not system rows. */
  agentSteps: number;
  /** Set by the run's first `nextStep`: idle time between turns is not run time (D19). */
  runStartedAt: number | undefined;
  /** Human-held ms since `runStartedAt`; a takeover does not eat the agent's time budget. */
  humanMs: number;
  /** D14 layer 2: on-screen text matched an injection pattern during this run. */
  guarded: boolean;
  /** Proxy mode only: the host half of the CONNECT tunnel (src/egress.ts). */
  relay?: EgressRelay;
  /** Epoch ms the current human holder took the lock; undefined while nobody holds it. */
  humanSince?: number;
}

/** `deny: ['*']` denies every host (packages/safety/network/src/policy.ts). */
const DENY_ALL: NetworkPolicy = { deny: ['*'] };

/** Half-extents of the 320x96 OCR crop `ocrAround` reads around a point (plan 08 D13). */
const CROP_HALF_W = 160;
const CROP_HALF_H = 48;

const OCR_TIMEOUT_MS = 30_000;
const MAX_ASKED = 256;

function textOf(reply: unknown, key: string): string | null {
  if (typeof reply === 'object' && reply !== null && key in reply) {
    const v = Reflect.get(reply, key);
    if (typeof v === 'string') return v;
  }
  return null;
}

function parseScreen(reply: unknown): { width: number; height: number } {
  if (typeof reply === 'object' && reply !== null && 'screen' in reply) {
    const s = reply.screen;
    if (
      typeof s === 'object' &&
      s !== null &&
      'width' in s &&
      'height' in s &&
      typeof s.width === 'number' &&
      typeof s.height === 'number'
    ) {
      return { width: s.width, height: s.height };
    }
  }
  throw new DesktopError('host_failed', 'desktopd hello reply carried no screen size');
}

/**
 * Single owner of each desktop container, its input lock, its step counter and
 * (later) its recorder handle (plan 08 Global Constraints). No module-level
 * state: one instance per composition root, unlike the module map in
 * extensions/tools-browser/src/sessions.ts. Pinned by src/__tests__/manager.test.ts.
 */
export interface DesktopSessionManager {
  ensure(sessionId: string): Promise<SessionInfo>;
  has(sessionId: string): boolean;
  /** Runs `fn` as an agent op: waits out a human holder, serializes with other agent ops, bumps activity. */
  runAgentOp<T>(
    sessionId: string,
    fn: (ops: SessionOps) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  startRun(sessionId: string): StepRef;
  /** Starts the next run when the session exists; a no-op otherwise. Wiring calls it on `agent_done`. */
  endRun(sessionId: string): void;
  /** D14 layer 2: marks the session guarded for the rest of the run. */
  markGuarded(sessionId: string): void;
  isGuarded(sessionId: string): boolean;
  /** D17: the risk classifier flagged `toolCallId`, so an approval is being asked for it. */
  markApprovalAsked(toolCallId: string, reason: string): void;
  /** The reason `toolCallId` was flagged, once, when not yet consumed: the tool then ran (granted) or was refused (denied). */
  takeApprovalAsked(toolCallId: string): string | undefined;
  /**
   * OCR text of a 320x96 crop centred on an image-space point, clipped at the screen edges.
   * Null when the session has no running desktop: a probe never starts one.
   */
  ocrAround(sessionId: string, x: number, y: number): Promise<string | null>;
  /** Active window title ('' when none is active); null when the session has no running desktop. */
  activeWindowTitle(sessionId: string): Promise<string | null>;
  /** Next step of the current run. Throws `not_available` when the step or time budget is spent (D19). */
  nextStep(sessionId: string): StepRef;
  /** A step number for a `system` row (a refused egress, a take-over). Spends no budget and never throws on one. */
  nextSystemStep(sessionId: string): StepRef;
  takeover(sessionId: string, viewerId: string): Promise<void>;
  handback(sessionId: string, viewerId: string): void;
  lockState(sessionId: string): LockState;
  /** Returns a human-held lock to the agent, whoever holds it. No-op without a session or a holder. */
  releaseHuman(sessionId: string): void;
  /** Every lock transition of every session (the agent tool and the web lane both listen). Returns the unsubscribe. */
  onLockTransition(listener: DesktopLockListener): () => void;
  /** The slice the web live view and its RPCs use (plan 08 D18). One object per manager. */
  viewRegistry(): DesktopViewRegistry;
  takeHumanSpan(sessionId: string): HumanSpan | undefined;
  openVnc(sessionId: string, mode: 'view' | 'control'): ReturnType<DesktopHandle['openVnc']>;
  stopSession(sessionId: string): Promise<void>;
  sweepIdle(): Promise<string[]>;
  reapOrphans(): Promise<string[]>;
  /** Reaps orphans and starts the idle sweeper. */
  start(): Promise<void>;
  disposeAll(): Promise<void>;
}

export function createDesktopSessionManager(opts: DesktopManagerOptions): DesktopSessionManager {
  const now = opts.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const starting = new Map<string, Promise<Session>>();
  /** Containers being stopped; `ensure` waits so a new start never meets the old `docker rm -f`. */
  const stopping = new Map<string, Promise<void>>();
  const stoppingNames = new Set<string>();
  const lockListeners = new Set<DesktopLockListener>();
  /** Tool calls the risk classifier flagged and nobody consumed yet (D17). */
  const asked = new Map<string, string>();
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const host = hostname();
  /** An owner on this host whose pid is gone; an owner on another host is never judged dead from here. */
  const isDeadLocalOwner = (o: { host: string; pid: number }): boolean =>
    o.host === host && !isPidAlive(o.pid);
  const owner = opts.owner ?? `${host}:${process.pid}:${Date.now()}`;
  let sweeper: NodeJS.Timeout | undefined;

  const info = (s: Session): SessionInfo => ({
    sessionId: s.id,
    containerId: s.handle.id,
    geometry: s.geometry,
  });

  /** Next step number for a `system` or `human` row; spends no budget and never throws on one. */
  const systemStep = (s: Session): StepRef => {
    if (s.runSeq === 0) s.runSeq = 1;
    s.step += 1;
    return { runSeq: s.runSeq, step: s.step };
  };

  /** A person taking or returning control is a row in the replay (D12). Fire and forget: never fails the lock. */
  const recordHuman = (s: Session, tool: 'desktop_takeover' | 'desktop_handback'): void => {
    if (!opts.recorder) return;
    const ref = systemStep(s);
    opts.recorder
      .appendStep({
        sessionId: s.id,
        runSeq: ref.runSeq,
        step: ref.step,
        actor: 'human',
        tool,
        args: {},
        effect: 'none',
        guarded: s.guarded,
      })
      .catch((err: unknown) =>
        opts.logger?.warn('desktop human step recording failed', { sessionId: s.id, tool, err }),
      );
  };

  const onTransition = (s: Session, from: LockState, to: LockState): void => {
    const wasHuman = from.startsWith('human:');
    const isHuman = to.startsWith('human:');
    if (isHuman && !wasHuman) {
      s.humanSince = now();
      recordHuman(s, 'desktop_takeover');
    } else if (wasHuman && !isHuman) {
      if (s.runStartedAt !== undefined && s.humanSince !== undefined) {
        s.humanMs += now() - Math.max(s.humanSince, s.runStartedAt);
      }
      s.humanSince = undefined;
      recordHuman(s, 'desktop_handback');
    }
    for (const l of [...lockListeners, ...(opts.onLockTransition ? [opts.onLockTransition] : [])]) {
      try {
        l(s.id, from, to);
      } catch (err) {
        opts.logger?.warn('desktop lock listener failed', { sessionId: s.id, err });
      }
    }
  };

  /**
   * DSK-011. `host.start` removes a same-name container before it runs (a crash leftover). That is
   * only safe when no live process owns it: another live Ethos process on this host, or any process
   * on another host, would lose its desktop. An unlabelled container or a dead or own owner is a
   * leftover. Pinned by src/__tests__/manager.test.ts.
   */
  const assertNoLiveForeignOwner = async (sessionId: string): Promise<void> => {
    const name = containerNameFor(sessionId);
    const existing = (await opts.host.listOwned()).find((c) => c.name === name);
    if (!existing?.owner || existing.owner === owner) return;
    const o = parseOwner(existing.owner);
    if (!o || isDeadLocalOwner(o)) return;
    throw new DesktopError(
      'host_failed',
      `the desktop for this session is owned by another live process (${existing.owner})`,
      'Stop that process, or wait for it to release the desktop.',
    );
  };

  const open = async (sessionId: string): Promise<Session> => {
    await assertNoLiveForeignOwner(sessionId);
    const handle = await opts.host.start({
      sessionKey: sessionId,
      image: opts.image,
      resolution: opts.resolution,
      network: opts.network,
      limits: opts.limits,
      variant: opts.variant,
      ...(opts.eval ? { eval: true } : {}),
      owner,
    });
    try {
      const channel = await handle.openChannel();
      const hello: unknown = await channel.request({ op: 'hello' });
      const screen = parseScreen(hello);
      const t = now();
      // A restarted container (idle sweep, process restart, channel_closed, desktop.stop) keeps
      // its recorded history: continue after the highest recorded run so steps never collide.
      const seeded = await opts.recorder?.maxRunSeq(sessionId).catch((err: unknown) => {
        opts.logger?.warn('desktop run sequence seed failed', { sessionId, err });
        return 0;
      });
      const session: Session = {
        id: sessionId,
        handle,
        channel,
        lock: createInputLock({
          now,
          onTransition: (from, to) => onTransition(session, from, to),
        }),
        geometry: createScreenGeometry({
          screenW: screen.width,
          screenH: screen.height,
          imageW: screen.width,
          imageH: screen.height,
        }),
        lastActivity: t,
        runSeq: seeded && seeded > 0 ? seeded + 1 : 0,
        step: 0,
        agentSteps: 0,
        runStartedAt: undefined,
        humanMs: 0,
        guarded: false,
      };
      if (opts.network === 'proxy') {
        session.relay = createEgressRelay({
          channel,
          policy: () => opts.networkPolicy?.(sessionId) ?? DENY_ALL,
          ...(opts.logger ? { logger: opts.logger } : {}),
          onDecision: (d) => opts.onEgressDecision?.(sessionId, d),
        });
      }
      sessions.set(sessionId, session);
      return session;
    } catch (e) {
      await handle.stop();
      throw e;
    }
  };

  const get = (sessionId: string): Session => {
    const s = sessions.get(sessionId);
    if (!s) throw new DesktopError('not_available', `no desktop session ${sessionId}`);
    return s;
  };

  /** Idempotent and shared: a second caller gets the first stop's promise. */
  const drop = (s: Session): Promise<void> => {
    if (sessions.get(s.id) === s) sessions.delete(s.id);
    const running = stopping.get(s.id);
    if (running) return running;
    stoppingNames.add(s.handle.id);
    const p: Promise<void> = (async () => {
      s.lock.forceRelease();
      s.relay?.close();
      await s.channel.close();
      await s.handle.stop();
    })().finally(() => {
      stoppingNames.delete(s.handle.id);
      if (stopping.get(s.id) === p) stopping.delete(s.id);
    });
    stopping.set(s.id, p);
    return p;
  };

  const ensure = async (sessionId: string): Promise<Session> => {
    for (;;) {
      const live = sessions.get(sessionId);
      if (live) return live;
      const stop = stopping.get(sessionId);
      if (stop) {
        await stop.catch((err: unknown) =>
          opts.logger?.warn('desktop stop failed', { sessionId, err }),
        );
        continue;
      }
      let p = starting.get(sessionId);
      if (!p) {
        p = open(sessionId).finally(() => starting.delete(sessionId));
        starting.set(sessionId, p);
      }
      return p;
    }
  };

  const sweepIdle = async (): Promise<string[]> => {
    const t = now();
    const stopped: string[] = [];
    for (const s of [...sessions.values()]) {
      const idleMs = t - s.lastActivity;
      if (
        sessions.get(s.id) === s &&
        s.lock.state === 'idle' &&
        idleMs > opts.idleTimeoutMin * 60_000
      ) {
        await drop(s);
        stopped.push(s.id);
      }
    }
    return stopped;
  };

  /**
   * Plan 08 D4 reaper, scoped to containers no live process owns. A container is left alone when
   * this manager holds it (live, starting or stopping), when its `ethos.owner` label names a live
   * process on this host or any process on another host, and when it has no label but is younger
   * than the idle timeout. Pinned by src/__tests__/manager.test.ts.
   */
  const reapOrphans = async (): Promise<string[]> => {
    const mine = new Set<string>([
      ...[...sessions.values()].map((s) => s.handle.id),
      ...stoppingNames,
      // A start in flight has no handle yet: the host names it from the session key.
      ...[...starting.keys()].map((id) => containerNameFor(id)),
    ]);
    const t = now();
    const reaped: string[] = [];
    for (const c of await opts.host.listOwned()) {
      if (mine.has(c.name)) continue;
      const o = c.owner ? parseOwner(c.owner) : undefined;
      let orphan: boolean;
      if (c.owner === owner) orphan = false;
      else if (o) orphan = isDeadLocalOwner(o);
      else orphan = c.createdAtMs !== undefined && t - c.createdAtMs > opts.idleTimeoutMin * 60_000;
      if (!orphan) continue;
      await opts.host.remove(c.name);
      reaped.push(c.name);
    }
    return reaped;
  };

  const registry: DesktopViewRegistry = {
    snapshot(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return undefined;
      const state = s.lock.state;
      const lock: DesktopLockView = state.startsWith('human:')
        ? { holder: 'human', viewerId: state.slice('human:'.length), since: s.humanSince ?? now() }
        : state === 'agent'
          ? { holder: 'agent' }
          : { holder: 'idle' };
      return {
        lock,
        screen: { width: s.geometry.screenW, height: s.geometry.screenH },
        run:
          s.runSeq > 0 ? { runSeq: s.runSeq, step: s.step, maxSteps: opts.maxStepsPerRun } : null,
        network: opts.network,
        guarded: s.guarded,
      };
    },
    openVnc: (sessionId, mode) => get(sessionId).handle.openVnc(mode),
    async takeover(sessionId, viewerId) {
      await manager.takeover(sessionId, viewerId);
      return { since: sessions.get(sessionId)?.humanSince ?? now() };
    },
    handback: (sessionId, viewerId) => manager.handback(sessionId, viewerId),
    async stop(sessionId) {
      const had = sessions.has(sessionId);
      await manager.stopSession(sessionId);
      return had;
    },
    onLockTransition: (listener) => manager.onLockTransition(listener),
    listSteps: async (sessionId, runSeq) =>
      (await opts.recorder?.listSteps(sessionId, runSeq)) ?? [],
    latestFramedStep: async (sessionId) =>
      (await opts.recorder?.latestFramedStep(sessionId)) ?? null,
    readFrame: async (sessionId, runSeq, step) =>
      (await opts.recorder?.readFrame(sessionId, runSeq, step)) ?? null,
  };

  const manager: DesktopSessionManager = {
    async ensure(sessionId) {
      return info(await ensure(sessionId));
    },
    has: (sessionId) => sessions.has(sessionId),
    async runAgentOp(sessionId, fn, signal) {
      const s = await ensure(sessionId);
      try {
        return await s.lock.withAgent(
          async () => {
            s.lastActivity = now();
            const result = await fn({
              request: (op, sig) => s.channel.request(op, sig ?? signal),
              geometry: s.geometry,
            });
            s.lastActivity = now();
            return result;
          },
          { waitMs: opts.takeoverWaitMs, ...(signal ? { signal } : {}) },
        );
      } catch (e) {
        if (e instanceof DesktopError && e.desktopCode === 'channel_closed') {
          opts.logger?.warn('desktop channel closed; dropping session', { sessionId });
          if (sessions.get(sessionId) === s) await drop(s);
        }
        throw e;
      }
    },
    startRun(sessionId) {
      const s = get(sessionId);
      s.runSeq += 1;
      s.step = 0;
      s.agentSteps = 0;
      s.runStartedAt = undefined;
      s.humanMs = 0;
      s.guarded = false;
      return { runSeq: s.runSeq, step: 0 };
    },
    endRun(sessionId) {
      if (sessions.has(sessionId)) this.startRun(sessionId);
    },
    markGuarded(sessionId) {
      const s = sessions.get(sessionId);
      if (s) s.guarded = true;
    },
    isGuarded: (sessionId) => sessions.get(sessionId)?.guarded ?? false,
    markApprovalAsked(toolCallId, reason) {
      asked.set(toolCallId, reason);
      // A flagged call that never reaches a tool or an after-hook must not grow the set forever.
      if (asked.size > MAX_ASKED) {
        const oldest = asked.keys().next();
        if (!oldest.done) asked.delete(oldest.value);
      }
    },
    takeApprovalAsked(toolCallId) {
      const reason = asked.get(toolCallId);
      asked.delete(toolCallId);
      return reason;
    },
    async ocrAround(sessionId, x, y) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      const g = s.geometry;
      const x0 = Math.max(0, x - CROP_HALF_W);
      const y0 = Math.max(0, y - CROP_HALF_H);
      const x1 = Math.min(g.imageW - 1, x + CROP_HALF_W - 1);
      const y1 = Math.min(g.imageH - 1, y + CROP_HALF_H - 1);
      if (x1 < x0 || y1 < y0) return null;
      const a = g.toScreen({ x: x0, y: y0 });
      const b = g.toScreen({ x: x1, y: y1 });
      const reply = await s.channel.request({
        op: 'ocr',
        region: { x: a.x, y: a.y, w: b.x - a.x + 1, h: b.y - a.y + 1 },
        timeoutMs: OCR_TIMEOUT_MS,
      });
      return textOf(reply, 'text');
    },
    async activeWindowTitle(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      return textOf(await s.channel.request({ op: 'active_window' }), 'title') ?? '';
    },
    nextStep(sessionId) {
      const s = get(sessionId);
      if (s.runSeq === 0) s.runSeq = 1;
      s.runStartedAt ??= now();
      if (s.agentSteps >= opts.maxStepsPerRun) {
        throw new DesktopError(
          'not_available',
          'step budget exhausted; report progress to the user',
        );
      }
      if (now() - s.runStartedAt - s.humanMs > opts.maxRunMinutes * 60_000) {
        throw new DesktopError(
          'not_available',
          'time budget exhausted; report progress to the user',
        );
      }
      s.step += 1;
      s.agentSteps += 1;
      return { runSeq: s.runSeq, step: s.step };
    },
    nextSystemStep: (sessionId) => systemStep(get(sessionId)),
    async takeover(sessionId, viewerId) {
      const s = get(sessionId);
      await s.lock.takeHuman(viewerId);
      s.lastActivity = now();
    },
    handback(sessionId, viewerId) {
      const s = get(sessionId);
      s.lock.handBack(viewerId);
      s.lastActivity = now();
    },
    lockState: (sessionId) => get(sessionId).lock.state,
    releaseHuman: (sessionId) => sessions.get(sessionId)?.lock.forceRelease(),
    onLockTransition(listener) {
      lockListeners.add(listener);
      return () => {
        lockListeners.delete(listener);
      };
    },
    viewRegistry: () => registry,
    takeHumanSpan: (sessionId) => sessions.get(sessionId)?.lock.takeHumanSpan(),
    openVnc: (sessionId, mode) => get(sessionId).handle.openVnc(mode),
    async stopSession(sessionId) {
      // A start in flight finishes first, then is stopped: stop never silently loses to it.
      const pending = starting.get(sessionId);
      if (pending) {
        await pending.catch((err: unknown) =>
          opts.logger?.warn('desktop start failed while stopping', { sessionId, err }),
        );
      }
      const s = sessions.get(sessionId);
      if (s) await drop(s);
      await stopping.get(sessionId);
    },
    sweepIdle,
    reapOrphans,
    async start() {
      await this.reapOrphans();
      if (!sweeper) {
        sweeper = setInterval(() => {
          sweepIdle().catch((err: unknown) =>
            opts.logger?.error('desktop idle sweep failed', { err }),
          );
        }, opts.sweepIntervalMs ?? 60_000);
        sweeper.unref();
      }
    },
    async disposeAll() {
      if (sweeper) clearInterval(sweeper);
      sweeper = undefined;
      await Promise.allSettled([...starting.values()]);
      for (const s of [...sessions.values()]) await drop(s);
      await Promise.allSettled([...stopping.values()]);
    },
  };
  return manager;
}
