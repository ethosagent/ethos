import type { Duplex } from 'node:stream';
import type { LockState } from './input-lock';
import type { DesktopStepRow } from './recorder';

// The slice of the session manager the web live view needs (plan 08 D12, D18, Task 6.2/6.3).
//
// `apps/web-api` mirrors this shape structurally (apps/web-api/src/desktop/registry.ts) instead of
// importing it, the way `browserTakeoverSessions` is typed: web-api declares what it needs, the
// composition root hands in `manager.viewRegistry()`, and `tsc` in apps/ethos checks the match.
// The lane never changes the input lock itself. It asks the manager, which stays the single owner.

/** Who holds the input lock. The human variant carries the holder's viewer id (a capability token). */
export type DesktopLockView =
  | { holder: 'agent' }
  | { holder: 'idle' }
  | { holder: 'human'; viewerId: string; since: number };

export interface DesktopViewSnapshot {
  lock: DesktopLockView;
  screen: { width: number; height: number };
  /** The current run, or null before the first one starts. */
  run: { runSeq: number; step: number; maxSteps: number } | null;
  network: 'none' | 'proxy';
  guarded: boolean;
}

export type DesktopLockListener = (sessionId: string, from: LockState, to: LockState) => void;

export interface DesktopViewRegistry {
  /** The live state of a desktop this process owns; undefined when it owns none for the session. */
  snapshot(sessionId: string): DesktopViewSnapshot | undefined;
  /** A raw RFB byte stream to the view-only (`view`) or input-accepting (`control`) VNC server. */
  openVnc(sessionId: string, mode: 'view' | 'control'): Promise<Duplex>;
  /** Hands the input lock to a viewer. Throws `lock_held` when another viewer holds it. */
  takeover(sessionId: string, viewerId: string): Promise<{ since: number }>;
  /** Returns the lock to the agent. Throws `lock_held` for anyone but the holder. */
  handback(sessionId: string, viewerId: string): void;
  /** Stops the session's container. False when this process had none. */
  stop(sessionId: string): Promise<boolean>;
  /** Every lock transition of every session. Returns the unsubscribe. */
  onLockTransition(listener: DesktopLockListener): () => void;
  /** Recorded steps of a session (any process's, from the shared sessions.db); empty without a recorder. */
  listSteps(sessionId: string, runSeq?: number): Promise<DesktopStepRow[]>;
  /** Newest recorded row of a session that has a frame; null without a recorder or a frame. */
  latestFramedStep(sessionId: string): Promise<DesktopStepRow | null>;
  /** A recorded frame's PNG bytes, or null when it was never written or has been pruned. */
  readFrame(sessionId: string, runSeq: number, step: number): Promise<Uint8Array | null>;
}
