import type { Duplex } from 'node:stream';

// What web-api needs from the desktop session manager (plan 08 D18, Tasks 6.2 and 6.3).
//
// A STRUCTURAL mirror of `DesktopViewRegistry` in extensions/tools-desktop/src/view-registry.ts,
// typed here the way `browserTakeoverSessions` is (browser/takeover-socket.ts): web-api declares
// the lookup it needs, the composition root hands in `manager.viewRegistry()`, and `tsc` in
// apps/ethos checks that the two match. web-api never imports the extension.
//
// The registry is injected, absent by default. Absent means "this process owns no desktop", so
// every lane and RPC answers with the honest `session_unavailable` rather than a blank view.

export type DesktopLockState = 'idle' | 'agent' | `human:${string}`;

export type DesktopLockView =
  | { holder: 'agent' }
  | { holder: 'idle' }
  | { holder: 'human'; viewerId: string; since: number };

export interface DesktopViewSnapshot {
  lock: DesktopLockView;
  screen: { width: number; height: number };
  run: { runSeq: number; step: number; maxSteps: number } | null;
  network: 'none' | 'proxy';
  guarded: boolean;
}

/** The fields of a recorded step the RPC and the frames route read. */
export interface DesktopStepRecord {
  runSeq: number;
  step: number;
  /** Epoch ms. */
  ts: number;
  actor: 'agent' | 'human' | 'system';
  tool: string;
  effect: string;
  approval: 'none' | 'asked' | 'granted' | 'denied';
  framePath: string | null;
}

export interface DesktopViewRegistry {
  /** Live state of a desktop this process owns; undefined when it owns none for the session. */
  snapshot(sessionId: string): DesktopViewSnapshot | undefined;
  openVnc(sessionId: string, mode: 'view' | 'control'): Promise<Duplex>;
  takeover(sessionId: string, viewerId: string): Promise<{ since: number }>;
  handback(sessionId: string, viewerId: string): void;
  stop(sessionId: string): Promise<boolean>;
  onLockTransition(
    listener: (sessionId: string, from: DesktopLockState, to: DesktopLockState) => void,
  ): () => void;
  listSteps(sessionId: string, runSeq?: number): Promise<DesktopStepRecord[]>;
  latestFramedStep(sessionId: string): Promise<DesktopStepRecord | null>;
  readFrame(sessionId: string, runSeq: number, step: number): Promise<Uint8Array | null>;
}

/** The lane's live viewers, which the RPC layer reads: a viewer id is only valid while its socket is. */
export interface DesktopViewerTable {
  has(sessionId: string, viewerId: string): boolean;
  count(sessionId: string): number;
}
