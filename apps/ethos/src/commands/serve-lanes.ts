import type { ListenResult } from './serve-listen';

// The web API's WebSocket lanes, attached to / closed with the one listening server. Pulled out of
// `serve.ts` so the lane list lives in one place. Every lane shares the web API's upgrade router,
// so attach order does not matter and no path can swallow another's upgrade.

type Server = ListenResult['server'];

interface UpgradeLane {
  attach(server: Server): void;
  close(): Promise<void>;
}

export interface WebLanes {
  /** Talk-mode's persistent binary lane (`GET /voice/ws`); unattached, the browser uses the batch RPCs. */
  voiceSocket: UpgradeLane;
  /** The wake-satellite lane (`GET /satellite/ws`). */
  satelliteSocket: UpgradeLane;
  /** The browser-takeover screencast lane (`GET /browser/takeover/ws`); unattached, the panel only errors. */
  takeoverSocket: UpgradeLane;
  /** The desktop live-view lane (`GET /desktop/vnc/ws`, plan 08 Task 6.2); unattached, the desktop view shows "unavailable". */
  desktopSocket: UpgradeLane;
  /** The laptop-node lane, present only when nodes were passed. */
  nodeSocket?: { attach(server: Server): void };
}

export function attachWebLanes(lanes: WebLanes, server: Server): void {
  lanes.voiceSocket.attach(server);
  lanes.satelliteSocket.attach(server);
  lanes.takeoverSocket.attach(server);
  lanes.desktopSocket.attach(server);
  lanes.nodeSocket?.attach(server);
}

export function closeWebLanes(lanes: WebLanes): Promise<unknown> {
  return Promise.all([
    lanes.voiceSocket.close(),
    lanes.satelliteSocket.close(),
    lanes.takeoverSocket.close(),
    lanes.desktopSocket.close(),
  ]);
}
