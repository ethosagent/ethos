import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Logger } from '@ethosagent/types';
import {
  DESKTOP_MAX_VIEWERS_PER_SESSION,
  DESKTOP_VNC_CLOSE_CODES,
  DESKTOP_VNC_SOCKET_PATH,
  type DesktopVncCloseReason,
  type DesktopVncHello,
} from '@ethosagent/web-contracts';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';
import {
  refuseUpgrade,
  registerUpgradeRoute,
  type UpgradableServer,
} from '../voice/upgrade-router';
import { originAllowed } from '../voice/voice-socket';
import type { DesktopLockState, DesktopViewerTable, DesktopViewRegistry } from './registry';

// The live view of the desktop (plan 08 Task 6.2, D11, D12, D18).
//
// One WebSocket per viewer at `/desktop/vnc/ws?sessionId=<id>`. The lane sends a TEXT `hello`
// carrying a server-issued viewer id, then relays raw RFB bytes between the browser and one of the
// container's two x11vnc servers. Which one is the manager's decision, not the browser's: a viewer
// is on the view-only server (`:5900`) except while the manager's input lock is
// `human:<its viewer id>`, when its upstream is swapped to the control server (`:5901`). View-only
// is therefore enforced by the server a viewer is connected to, never by noVNC's client flag.
//
// THE LANE NEVER CHANGES THE LOCK. `desktop.takeover` / `desktop.handback` do, through the manager
// (single owner, plan §Global Constraints). The lane only listens to lock transitions and swaps
// upstreams, and on a socket close that finds its viewer holding the lock it asks the manager to
// hand back, so a closed tab cannot leave the agent waiting out `takeover.waitMs`.
//
// A swap re-sends the SAME hello and starts a new RFB handshake on the same socket, which keeps
// the viewer id (the capability token for takeover and handback) stable. Client frames that arrive
// before the new handshake began are bytes of the OLD RFB session (sent before the client saw the
// new hello) and would corrupt the new one, so the lane drops client frames until the first one
// that starts with the `RFB ` protocol-version line.
//
// Same-process boundary (D18): the registry is injected and absent by default, exactly as for the
// browser takeover lane. A session this process holds no desktop for is refused with
// `session_unavailable` and a sentence, never a blank canvas.

/** Largest client frame accepted. RFB client messages are tiny; the ceiling is for clipboard text. */
export const MAX_DESKTOP_CLIENT_FRAME_BYTES = 1024 * 1024;

/** Bytes queued toward a browser before the upstream is paused. */
const MAX_BUFFERED_TO_CLIENT = 4 * 1024 * 1024;

/** A WebSocket close reason is limited to 123 bytes, so each sentence is kept short. */
export const DESKTOP_CLOSE_SENTENCES: Record<DesktopVncCloseReason, string> = {
  unauthenticated: 'Your session ended. Sign in again to view the desktop.',
  forbidden: 'This page is not allowed to view the desktop.',
  session_unknown: 'No such conversation.',
  lock_held: 'Another viewer has control. You can only watch.',
  session_unavailable:
    'No desktop is running for this session in this process; one run by the gateway cannot be viewed here.',
  too_many_viewers: `Already ${DESKTOP_MAX_VIEWERS_PER_SESSION} viewers on this desktop.`,
};

export interface DesktopVncSocketOptions {
  /** Desktops this process owns. Absent: every lane is refused with `session_unavailable`. */
  registry?: DesktopViewRegistry;
  /** Credential check for the upgrade request. False closes the socket with 4401. */
  authenticate(req: IncomingMessage): Promise<boolean>;
  /**
   * Whether the chat session exists and the caller may see it, the same question the chat RPCs ask
   * (`SessionsService.get`). Distinguishes 4404 (no such conversation) from 4410 (a conversation
   * whose desktop this process does not own).
   */
  sessionVisible(sessionId: string): Promise<boolean>;
  /** Extra Origins allowed beyond loopback. Same rule as the HTTP surface. */
  allowedOrigins?: string[];
  path?: string;
  logger?: Logger;
}

export interface DesktopVncSocket {
  attach(server: UpgradableServer): void;
  /** Live viewers, for `desktop.takeover` to validate a viewer id against. */
  readonly viewers: DesktopViewerTable;
  readonly laneCount: number;
  close(): Promise<void>;
}

interface Viewer {
  socket: WebSocket;
  sessionId: string;
  viewerId: string;
  /** The mode the upstream is (or is being swapped to). */
  mode: 'view' | 'control';
  upstream: Duplex | null;
  /** Bumped on every swap; a late `openVnc` for an older generation is discarded. */
  generation: number;
  /** Until the first client frame that starts with the RFB version line, client frames are dropped. */
  awaitingHandshake: boolean;
  closed: boolean;
  /** Bytes handed to `ws.send` that have not been flushed yet. */
  queued: number;
}

const RFB_MAGIC = 'RFB ';

function bytesOf(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function hello(viewerId: string): string {
  const frame: DesktopVncHello = { type: 'hello', viewerId };
  return JSON.stringify(frame);
}

export function createDesktopVncSocket(opts: DesktopVncSocketOptions): DesktopVncSocket {
  const path = opts.path ?? DESKTOP_VNC_SOCKET_PATH;
  // `maxPayload` is the wire-level bound on what an authenticated client can make the process
  // allocate; over it `ws` fails the connection with 1009 before a byte reaches the upstream.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_DESKTOP_CLIENT_FRAME_BYTES });
  const viewers = new Map<WebSocket, Viewer>();

  const closeWith = (socket: WebSocket, reason: DesktopVncCloseReason): void => {
    socket.close(DESKTOP_VNC_CLOSE_CODES[reason], DESKTOP_CLOSE_SENTENCES[reason]);
  };

  const countFor = (sessionId: string): number => {
    let n = 0;
    for (const v of viewers.values()) if (v.sessionId === sessionId && !v.closed) n += 1;
    return n;
  };

  const table: DesktopViewerTable = {
    has(sessionId, viewerId) {
      for (const v of viewers.values()) {
        if (!v.closed && v.sessionId === sessionId && v.viewerId === viewerId) return true;
      }
      return false;
    },
    count: countFor,
  };

  const dropUpstream = (v: Viewer): void => {
    const up = v.upstream;
    v.upstream = null;
    if (!up) return;
    up.removeAllListeners('data');
    up.removeAllListeners('end');
    up.removeAllListeners('close');
    // An error after we stopped listening must not crash the process.
    up.on('error', () => undefined);
    up.destroy();
  };

  const sendToClient = (v: Viewer, up: Duplex, chunk: Buffer): void => {
    if (v.socket.readyState !== v.socket.OPEN) return;
    v.queued += chunk.length;
    if (v.queued > MAX_BUFFERED_TO_CLIENT) up.pause();
    v.socket.send(chunk, { binary: true }, () => {
      v.queued -= chunk.length;
      if (v.queued <= MAX_BUFFERED_TO_CLIENT / 2 && v.upstream === up) up.resume();
    });
  };

  /** Point the viewer at the view-only or control VNC server and restart its RFB handshake. */
  const attachUpstream = async (v: Viewer, mode: 'view' | 'control'): Promise<void> => {
    const registry = opts.registry;
    if (!registry) return;
    v.generation += 1;
    const generation = v.generation;
    v.mode = mode;
    dropUpstream(v);
    v.awaitingHandshake = true;
    let up: Duplex;
    try {
      up = await registry.openVnc(v.sessionId, mode);
    } catch (err) {
      if (v.closed || v.generation !== generation) return;
      opts.logger?.warn('desktop vnc upstream failed to open', {
        sessionId: v.sessionId,
        mode,
        err,
      });
      closeWith(v.socket, 'session_unavailable');
      return;
    }
    if (v.closed || v.generation !== generation) {
      up.on('error', () => undefined);
      up.destroy();
      return;
    }
    v.upstream = up;
    // The hello goes out BEFORE the first RFB byte: the client starts a new handshake on it.
    v.socket.send(hello(v.viewerId));
    up.on('data', (chunk: Buffer) => sendToClient(v, up, chunk));
    up.on('error', (err: Error) =>
      opts.logger?.warn('desktop vnc upstream error', { sessionId: v.sessionId, err }),
    );
    const ended = (): void => {
      if (v.upstream !== up || v.closed) return;
      v.upstream = null;
      // Not a lane decision (no 44xx code): the client reconnects with backoff and then learns why.
      v.socket.close(1011, 'The desktop connection ended.');
    };
    up.once('end', ended);
    up.once('close', ended);
  };

  // The lane's only input from the lock: swap the upstream of the viewer that now holds it, and of
  // the viewer that just lost it. Everyone else stays on the view-only server.
  const unsubscribe = opts.registry?.onLockTransition(
    (sessionId: string, _from: DesktopLockState, to: DesktopLockState) => {
      for (const v of [...viewers.values()]) {
        if (v.closed || v.sessionId !== sessionId) continue;
        const want = to === `human:${v.viewerId}` ? 'control' : 'view';
        if (want !== v.mode) void attachUpstream(v, want);
      }
    },
  );

  const retire = (v: Viewer): void => {
    if (v.closed) return;
    // Hand back FIRST, while the viewer still counts as live: the manager answers the
    // transition by telling the other viewers.
    const registry = opts.registry;
    const snap = registry?.snapshot(v.sessionId);
    if (registry && snap?.lock.holder === 'human' && snap.lock.viewerId === v.viewerId) {
      try {
        registry.handback(v.sessionId, v.viewerId);
      } catch (err) {
        opts.logger?.warn('desktop hand-back on socket close failed', {
          sessionId: v.sessionId,
          err,
        });
      }
    }
    v.closed = true;
    v.generation += 1;
    dropUpstream(v);
    viewers.delete(v.socket);
  };

  const onConnection = (socket: WebSocket, req: IncomingMessage): void => {
    // Registered synchronously, before anything is awaited, so a frame or a close that arrives
    // during the admission checks below cannot be missed.
    let viewer: Viewer | undefined;
    socket.on('message', (data: RawData, isBinary: boolean) => {
      const v = viewer;
      // TEXT frames carry nothing in this lane's protocol; frames before admission have no upstream.
      if (!v || !isBinary || v.closed || !v.upstream) return;
      const bytes = bytesOf(data);
      if (v.awaitingHandshake) {
        if (bytes.subarray(0, RFB_MAGIC.length).toString('latin1') !== RFB_MAGIC) return;
        v.awaitingHandshake = false;
      }
      v.upstream.write(bytes);
    });
    socket.on('close', () => {
      if (viewer) retire(viewer);
    });
    socket.on('error', (err: Error) => opts.logger?.warn('desktop vnc socket error', { err }));

    void (async () => {
      let authed = false;
      try {
        authed = await opts.authenticate(req);
      } catch (err) {
        opts.logger?.warn('desktop vnc authenticate failed', { err });
      }
      if (!authed) return closeWith(socket, 'unauthenticated');
      if (socket.readyState !== socket.OPEN) return;

      const sessionId = new URL(req.url ?? '', 'http://localhost').searchParams.get('sessionId');
      if (!sessionId) return closeWith(socket, 'session_unknown');
      const registry = opts.registry;
      if (!registry?.snapshot(sessionId)) {
        let visible = false;
        try {
          visible = await opts.sessionVisible(sessionId);
        } catch (err) {
          opts.logger?.warn('desktop vnc session lookup failed', { sessionId, err });
        }
        return closeWith(socket, visible ? 'session_unavailable' : 'session_unknown');
      }
      // Seen only for sessions this process owns: an unknown id never learns the cap.
      if (countFor(sessionId) >= DESKTOP_MAX_VIEWERS_PER_SESSION) {
        return closeWith(socket, 'too_many_viewers');
      }
      if (socket.readyState !== socket.OPEN) return;

      const v: Viewer = {
        socket,
        sessionId,
        viewerId: randomUUID(),
        mode: 'view',
        upstream: null,
        generation: 0,
        awaitingHandshake: true,
        closed: false,
        queued: 0,
      };
      viewer = v;
      viewers.set(socket, v);
      await attachUpstream(v, 'view');
    })();
  };
  wss.on('connection', onConnection);

  // Path matching is the router's job; this handler only sees requests for `path` and owns the
  // Origin policy. Credentials are checked after the upgrade so a refusal reaches the browser as a
  // close code it can read (a failed upgrade surfaces as an opaque 1006).
  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (!originAllowed(req.headers.origin, req.headers.host, opts.allowedOrigins)) {
      refuseUpgrade(socket, 403, 'Forbidden');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };

  let detach: (() => void) | null = null;

  return {
    attach(server: UpgradableServer): void {
      detach?.();
      detach = registerUpgradeRoute(server, path, handleUpgrade);
    },
    viewers: table,
    get laneCount(): number {
      return viewers.size;
    },
    close(): Promise<void> {
      detach?.();
      detach = null;
      unsubscribe?.();
      for (const v of [...viewers.values()]) {
        retire(v);
        v.socket.close(1001, 'Server shutting down.');
      }
      return new Promise((resolve) => wss.close(() => resolve()));
    },
  };
}
