import { DesktopError } from './errors';

export type LockState = 'idle' | 'agent' | `human:${string}`;

export interface HumanSpan {
  viewerId: string;
  from: number;
  to: number;
}

export interface InputLockOptions {
  now?: () => number;
  /** How long `takeHuman` waits for an in-flight agent op. Default 5 s (plan D12). */
  takeWaitMs?: number;
  onTransition?: (from: LockState, to: LockState) => void;
}

export interface AgentOpOptions {
  /** How long the call waits out a human holder before taking the lock back (`desktop.takeover.waitMs`). */
  waitMs: number;
  signal?: AbortSignal;
}

export interface InputLock {
  readonly state: LockState;
  withAgent<T>(fn: () => Promise<T>, opts: AgentOpOptions): Promise<T>;
  takeHuman(viewerId: string): Promise<void>;
  /** Only the holder may hand back; anyone else gets `lock_held`. */
  handBack(viewerId: string): void;
  /** Returns the lock to the agent whoever holds it (socket closed, wait timed out, session stopped). */
  forceRelease(): void;
  /** The most recent human control span, returned once so the next agent result can mention it. */
  takeHumanSpan(): HumanSpan | undefined;
}

/**
 * Plan 08 D12: one owner of three states, `agent | human:<viewerId> | idle`.
 * `agent` means an agent op is in flight, `idle` means nobody holds it. The
 * state is derived from (human holder, in-flight op count), so a stuck op that
 * outlives a take-over cannot clobber the human state. Agent ops are FIFO
 * serialized. The manager (src/manager.ts) is the only caller, and
 * src/__tests__/input-lock.test.ts pins every transition.
 */
export function createInputLock(opts: InputLockOptions = {}): InputLock {
  const now = opts.now ?? Date.now;
  const takeWaitMs = opts.takeWaitMs ?? 5000;
  let human: { viewerId: string; since: number } | undefined;
  const holder = () => human;
  let running = 0;
  let lastSpan: HumanSpan | undefined;
  let last: LockState = 'idle';
  const humanClearWaiters = new Set<() => void>();
  const idleWaiters = new Set<() => void>();
  const mutexQueue: Array<() => void> = [];
  let mutexHeld = false;

  const derive = (): LockState =>
    human ? `human:${human.viewerId}` : running > 0 ? 'agent' : 'idle';
  const sync = (): void => {
    const next = derive();
    if (next === last) return;
    const from = last;
    last = next;
    opts.onTransition?.(from, next);
  };
  const releaseHuman = (): void => {
    if (!human) return;
    lastSpan = { viewerId: human.viewerId, from: human.since, to: now() };
    human = undefined;
    sync();
    for (const w of [...humanClearWaiters]) w();
  };
  const grantNow = (): (() => void) => {
    mutexHeld = true;
    return () => {
      mutexHeld = false;
      mutexQueue.shift()?.();
    };
  };
  const acquireMutex = (signal?: AbortSignal): Promise<() => void> =>
    new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve(grantNow());
      };
      const onAbort = (): void => {
        const i = mutexQueue.indexOf(grant);
        if (i !== -1) mutexQueue.splice(i, 1);
        reject(new DesktopError('aborted', 'desktop call aborted while queued'));
      };
      if (!mutexHeld) grant();
      else {
        mutexQueue.push(grant);
        signal?.addEventListener('abort', onAbort, { once: true });
      }
    });
  /** Resolves true when the human released, false when `waitMs` ran out first. */
  const waitHumanClear = (waitMs: number, signal?: AbortSignal): Promise<boolean> =>
    new Promise((resolve, reject) => {
      if (!human) return resolve(true);
      const cleanup = (): void => {
        clearTimeout(timer);
        humanClearWaiters.delete(onClear);
        signal?.removeEventListener('abort', onAbort);
      };
      const onClear = (): void => {
        cleanup();
        resolve(true);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new DesktopError('aborted', 'desktop call aborted while a person had control'));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, waitMs);
      humanClearWaiters.add(onClear);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

  return {
    get state() {
      return last;
    },
    async withAgent(fn, o) {
      if (o.signal?.aborted) throw new DesktopError('aborted', 'desktop call aborted');
      for (;;) {
        if (human) {
          // A fresh wait per human hold: a second person taking over after a hand-back is not
          // measured against the first one's clock.
          const cleared = await waitHumanClear(o.waitMs, o.signal);
          if (!cleared) releaseHuman();
        }
        // Grant synchronously when free so takeHuman, called right after, sees the op in flight.
        const release = mutexHeld ? await acquireMutex(o.signal) : grantNow();
        if (human) {
          // A person took over while this call was queued behind another op.
          release();
          continue;
        }
        running += 1;
        sync();
        try {
          return await fn();
        } finally {
          running -= 1;
          sync();
          if (running === 0) for (const w of [...idleWaiters]) w();
          release();
        }
      }
    },
    async takeHuman(viewerId) {
      if (human) {
        if (human.viewerId === viewerId) return;
        throw new DesktopError('lock_held', `the desktop is already controlled by another viewer`);
      }
      if (running > 0) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            idleWaiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, takeWaitMs);
          idleWaiters.add(done);
        });
      }
      // Re-read: another takeHuman may have won while this one waited (TS cannot see that).
      const winner = holder();
      if (winner) {
        if (winner.viewerId === viewerId) return;
        throw new DesktopError('lock_held', 'the desktop is already controlled by another viewer');
      }
      human = { viewerId, since: now() };
      sync();
    },
    handBack(viewerId) {
      if (!human) return;
      if (human.viewerId !== viewerId) {
        throw new DesktopError('lock_held', 'only the viewer who took control can hand it back');
      }
      releaseHuman();
    },
    forceRelease: releaseHuman,
    takeHumanSpan() {
      const span = lastSpan;
      lastSpan = undefined;
      return span;
    },
  };
}
