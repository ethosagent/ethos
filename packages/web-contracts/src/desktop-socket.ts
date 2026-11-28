import { z } from 'zod';

// Wire constants for the desktop live-view lane (plan 08 Task 6.1, D12, D18).
//
// Unlike `browser-takeover-socket.ts`, this lane does not define its own frame
// codec: the socket carries a raw RFB (VNC) byte stream, relayed between the
// viewer and the desktop's VNC server. What the contract owns is the path, the
// close codes and the one text frame that precedes the RFB bytes, so the web
// client and the web-api lane agree on why a socket ended and who the viewer is.

/** Path the lane is mounted at, relative to the web-api origin. */
export const DESKTOP_VNC_SOCKET_PATH = '/desktop/vnc/ws';

/**
 * WebSocket close codes the lane ends a viewer with. All are in the 4000-4999
 * application range. Names are what the client keys its message on.
 */
export const DESKTOP_VNC_CLOSE_CODES = {
  /** No valid cookie or bearer. */
  unauthenticated: 4401,
  /** Authenticated but not allowed (CSRF, origin, scope). */
  forbidden: 4403,
  /** No desktop session with that id. */
  session_unknown: 4404,
  /** Another viewer holds the input lock; this one may only watch. */
  lock_held: 4409,
  /** The desktop is owned by another process (D18), or is not running. */
  session_unavailable: 4410,
  /** More than {@link DESKTOP_MAX_VIEWERS_PER_SESSION} viewers on the session. */
  too_many_viewers: 4429,
} as const;

export type DesktopVncCloseReason = keyof typeof DESKTOP_VNC_CLOSE_CODES;
export type DesktopVncCloseCode = (typeof DESKTOP_VNC_CLOSE_CODES)[DesktopVncCloseReason];

/** Viewers allowed per desktop session before `4429 too_many_viewers`. */
export const DESKTOP_MAX_VIEWERS_PER_SESSION = 4;

/** The reason name for a close code, or `undefined` for a code this lane does not use. */
export function desktopVncCloseReason(code: number): DesktopVncCloseReason | undefined {
  for (const [name, value] of Object.entries(DESKTOP_VNC_CLOSE_CODES)) {
    if (value === code) return name as DesktopVncCloseReason;
  }
  return undefined;
}

/**
 * The FIRST frame the lane sends on a viewer socket, as a WebSocket TEXT frame;
 * every frame after it is binary RFB. `viewerId` is minted by the server, never
 * chosen by the client, and is the capability token `desktop.takeover` and
 * `desktop.handback` take as input (security review: a client-chosen id would
 * let one tab hand back another viewer's lock).
 */
export const DesktopVncHelloSchema = z.strictObject({
  type: z.literal('hello'),
  viewerId: z.string().min(1),
});
export type DesktopVncHello = z.infer<typeof DesktopVncHelloSchema>;
