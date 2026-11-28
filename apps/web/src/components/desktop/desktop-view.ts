import {
  type DESKTOP_VNC_CLOSE_CODES,
  type DesktopLockWire,
  type DesktopStatusWire,
  DesktopVncHelloSchema,
  desktopVncCloseReason,
} from '@ethosagent/web-contracts';
import { z } from 'zod';

// Pure view logic for the desktop live view and take-over (plan 08 Task 6.5).
// Kept apart from the components for the reason `useTakeoverSocket.ts` gives:
// every sentence and decision here is testable without a DOM or a socket.

// ---------------------------------------------------------------------------
// The lane's first frame
// ---------------------------------------------------------------------------

/**
 * The server-issued viewer id out of a socket TEXT frame, or null for anything
 * that is not exactly `{"type":"hello","viewerId":"…"}`. The id is minted by the
 * server (`DesktopVncHelloSchema`); the client never chooses one.
 */
export function parseHelloFrame(data: unknown): string | null {
  if (typeof data !== 'string') return null;
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const parsed = DesktopVncHelloSchema.safeParse(json);
  return parsed.success ? parsed.data.viewerId : null;
}

// ---------------------------------------------------------------------------
// Socket status and reconnect
// ---------------------------------------------------------------------------

export type DesktopViewStatus = 'connecting' | 'live' | 'unavailable' | 'ended';

/** Reconnect attempts after an unexpected drop, then the view reports `unavailable`. */
export const DESKTOP_RECONNECT_MAX = 5;

/** Backoff before reconnect attempt `attempt` (0-based): 500ms doubling, capped at 8s. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(500 * 2 ** Math.max(0, attempt), 8000);
}

const CLOSE_SENTENCES: Record<keyof typeof DESKTOP_VNC_CLOSE_CODES, string> = {
  unauthenticated: 'Your session ended. Sign in again to view the desktop.',
  forbidden: 'This page is not allowed to view the desktop.',
  session_unknown: 'This conversation has no desktop.',
  lock_held: 'Another viewer has control. You can only watch.',
  session_unavailable:
    'This desktop belongs to another Ethos process, such as the gateway, so it cannot be viewed from here.',
  too_many_viewers: 'Four viewers are already watching this desktop.',
};

/**
 * What a socket close means. A close code the lane uses is a decision — the
 * sentence says why and the client does NOT reconnect; any other code (a
 * dropped network, a restart) is worth the backoff.
 */
export function describeClose(code: number): { reconnect: boolean; notice: string | null } {
  const reason = desktopVncCloseReason(code);
  if (reason === undefined) return { reconnect: true, notice: null };
  return { reconnect: false, notice: CLOSE_SENTENCES[reason] };
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

/** The lock as a glyph AND a word — never colour alone. `holding` = this viewer holds it. */
export function lockLine(lock: DesktopLockWire, holding: boolean): { glyph: string; word: string } {
  switch (lock.holder) {
    case 'agent':
      return { glyph: '●', word: 'agent driving' };
    case 'human':
      return holding
        ? { glyph: '●', word: 'you are driving' }
        : { glyph: '●', word: 'another viewer driving' };
    case 'idle':
      return { glyph: '○', word: 'idle' };
  }
}

/** `agent driving · step 14/80 · 1280×800 · net none` — the dense row's text, without `guarded`. */
export function statusBarText(status: DesktopStatusWire, holding: boolean): string {
  const parts = [lockLine(status.lock, holding).word];
  if (status.run) parts.push(`step ${status.run.step}/${status.run.maxSteps}`);
  parts.push(`${status.screen.width}×${status.screen.height}`);
  parts.push(`net ${status.network}`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

const RpcFailureSchema = z.object({
  code: z.string().optional(),
  status: z.number().optional(),
  message: z.string().optional(),
});

/** The sentence a failed `desktop.*` call shows. 409 on take-over is `lock_held`. */
export function controlFailureNotice(err: unknown, op: 'takeover' | 'handback' | 'stop'): string {
  const parsed = RpcFailureSchema.safeParse(err);
  const failure = parsed.success ? parsed.data : {};
  if (failure.status === 409 || failure.code === 'CONFLICT') {
    return 'Another viewer has control';
  }
  if (failure.status === 412 || failure.code === 'PRECONDITION_FAILED') {
    return 'The desktop is not running';
  }
  if (failure.status === 403 || failure.code === 'FORBIDDEN') {
    return 'Only the viewer holding control can hand back';
  }
  if (failure.message) return failure.message;
  return op === 'takeover'
    ? 'Take over did not go through'
    : op === 'handback'
      ? 'Hand back did not go through'
      : 'Stop did not go through';
}

/** Whether a `desktop.status` failure means "this session has no desktop". */
export function isNoDesktop(err: unknown): boolean {
  const parsed = RpcFailureSchema.safeParse(err);
  if (!parsed.success) return false;
  return parsed.data.status === 404 || parsed.data.code === 'NOT_FOUND';
}

// ---------------------------------------------------------------------------
// The approval ring
// ---------------------------------------------------------------------------

/** Where an approval's click lands, in desktop pixels (`structured.target`, O7). */
export const DesktopTargetSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
});

/**
 * The ring's centre as a fraction of the canvas, so it lands at the scaled
 * coordinates whatever size noVNC draws the canvas at. Null when the point is
 * off the screen.
 */
export function targetRingFraction(
  target: unknown,
  screen: { width: number; height: number },
): { left: number; top: number } | null {
  const parsed = DesktopTargetSchema.safeParse(target);
  if (!parsed.success) return null;
  const { x, y } = parsed.data;
  if (x >= screen.width || y >= screen.height) return null;
  return { left: x / screen.width, top: y / screen.height };
}

/** A pointer is required to drive a desktop, same threshold as the browser takeover. */
export const DESKTOP_TAKEOVER_MIN_WIDTH = 760;

/** Whether this viewport can offer "Take over". Below it the view is watch-only. */
export function desktopTakeoverFits(width: number | undefined): boolean {
  return width !== undefined && width >= DESKTOP_TAKEOVER_MIN_WIDTH;
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

/** The selected replay row after a key: arrows step, Home/End jump, anything else keeps it. */
export function stepIndexAfterKey(index: number, key: string, length: number): number {
  if (length === 0) return 0;
  const last = length - 1;
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return Math.min(index + 1, last);
    case 'ArrowUp':
    case 'ArrowLeft':
      return Math.max(index - 1, 0);
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return Math.min(Math.max(index, 0), last);
  }
}

/** The `?desktop=1` search param that holds the stage open; the drawer and Chat share it. */
export const DESKTOP_PARAM = 'desktop';
