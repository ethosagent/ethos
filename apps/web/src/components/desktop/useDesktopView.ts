import { DESKTOP_VNC_SOCKET_PATH } from '@ethosagent/web-contracts';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  DESKTOP_RECONNECT_MAX,
  type DesktopViewStatus,
  describeClose,
  parseHelloFrame,
  reconnectDelayMs,
} from './desktop-view';
import { RfbChannel } from './rfb-channel';

// The browser half of the desktop live view (plan 08 Task 6.5, D11, D12).
//
// One WebSocket to `/desktop/vnc/ws`. Its first frame is a TEXT `hello` with
// the server-issued viewer id; every later frame is binary RFB. noVNC gets the
// socket through an `RfbChannel`, created when `hello` arrives. The lane sends
// `hello` again each time it swaps the upstream VNC server (view -> control ->
// view); that is the cue to drop the old RFB and start a new handshake on the
// same socket, which keeps the id and the lock holder stable across a swap.
//
// noVNC is imported on first use so the bundle that does not show a desktop
// does not carry it, and BEFORE the socket opens: a `hello` is handled
// synchronously, so the RFB is attached before the next frame is delivered.

export interface DesktopView {
  status: DesktopViewStatus;
  /** The honest sentence when the lane refuses or drops. Null while fine. */
  notice: string | null;
  /** The server-issued id `desktop.takeover` and `desktop.handback` take. Null until `hello`. */
  viewerId: string | null;
  /** The element noVNC draws into. */
  hostRef: RefObject<HTMLDivElement | null>;
  /**
   * This viewer holds the input lock: noVNC sends input only while true. The
   * lane's choice of VNC server is what actually enforces view-only (D11); this
   * is the client half.
   */
  setHolding: (holding: boolean) => void;
}

export interface DesktopViewOptions {
  sessionId: string | undefined;
  /** False keeps the socket closed. */
  enabled: boolean;
}

type RfbModule = typeof import('@novnc/novnc');

let rfbModule: Promise<RfbModule> | null = null;
function loadRfb(): Promise<RfbModule> {
  rfbModule ??= import('@novnc/novnc');
  return rfbModule;
}

/** ws(s):// URL for this page's web-api, the way `useTakeoverSocket` builds it. */
function socketUrl(sessionId: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}${DESKTOP_VNC_SOCKET_PATH}?sessionId=${encodeURIComponent(sessionId)}`;
}

export function useDesktopView(opts: DesktopViewOptions): DesktopView {
  const { sessionId, enabled } = opts;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<DesktopViewStatus>('connecting');
  const [notice, setNotice] = useState<string | null>(null);
  const [viewerId, setViewerId] = useState<string | null>(null);
  const holdingRef = useRef(false);
  const rfbRef = useRef<{ viewOnly: boolean } | null>(null);
  const setHolding = useCallback((holding: boolean): void => {
    holdingRef.current = holding;
    if (rfbRef.current) rfbRef.current.viewOnly = !holding;
  }, []);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    if (typeof WebSocket === 'undefined') return;

    let disposed = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let socket: WebSocket | null = null;
    let channel: RfbChannel | null = null;
    let rfb: InstanceType<RfbModule['default']> | null = null;

    const dropRfb = (): void => {
      rfbRef.current = null;
      const old = rfb;
      rfb = null;
      channel = null;
      old?.disconnect();
    };

    const connect = (RFB: RfbModule['default']): void => {
      setStatus('connecting');
      const ws = new WebSocket(socketUrl(sessionId));
      ws.binaryType = 'arraybuffer';
      socket = ws;

      ws.onmessage = (event: MessageEvent<unknown>) => {
        if (typeof event.data === 'string') {
          const id = parseHelloFrame(event.data);
          const host = hostRef.current;
          if (id === null || host === null) return;
          dropRfb();
          setViewerId(id);
          const next = new RfbChannel(ws);
          channel = next;
          const view = new RFB(host, next, { shared: true });
          view.scaleViewport = true;
          view.background = 'var(--bg-base)';
          view.viewOnly = !holdingRef.current;
          view.addEventListener('connect', () => {
            if (channel !== next) return;
            attempt = 0;
            setStatus('live');
            setNotice(null);
          });
          view.addEventListener('disconnect', () => {
            if (channel !== next || disposed) return;
            setStatus('unavailable');
            setNotice('The desktop connection dropped.');
          });
          rfb = view;
          rfbRef.current = view;
          return;
        }
        if (event.data instanceof ArrayBuffer) channel?.deliver(event.data);
      };

      ws.onclose = (event: CloseEvent) => {
        if (disposed || socket !== ws) return;
        channel?.fail();
        dropRfb();
        const close = describeClose(event.code);
        if (!close.reconnect) {
          setStatus('unavailable');
          setNotice(close.notice);
          return;
        }
        if (attempt >= DESKTOP_RECONNECT_MAX) {
          setStatus('unavailable');
          setNotice('The live view of the desktop dropped and could not reconnect.');
          return;
        }
        setStatus('connecting');
        timer = setTimeout(() => connect(RFB), reconnectDelayMs(attempt));
        attempt += 1;
      };
    };

    loadRfb().then(
      (mod) => {
        if (!disposed) connect(mod.default);
      },
      () => {
        if (disposed) return;
        setStatus('unavailable');
        setNotice('The desktop viewer could not be loaded.');
      },
    );

    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      dropRfb();
      const ws = socket;
      socket = null;
      if (ws) {
        ws.onmessage = null;
        ws.onclose = null;
        ws.close();
      }
      setViewerId(null);
    };
  }, [enabled, sessionId]);

  return { status, notice, viewerId, hostRef, setHolding };
}
