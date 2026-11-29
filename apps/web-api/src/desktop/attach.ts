import type { IncomingMessage } from 'node:http';
import { EthosError } from '@ethosagent/types';
import type { SessionsService } from '../features/sessions/service';
import { DesktopService } from '../services/desktop.service';
import type { DesktopViewRegistry } from './registry';
import { createDesktopVncSocket, type DesktopVncSocket } from './vnc-socket';

export interface DesktopLaneOptions {
  registry?: DesktopViewRegistry;
  sessionsService: Pick<SessionsService, 'get'>;
  authenticate(req: IncomingMessage): Promise<boolean>;
  allowedOrigins?: string[];
}

/**
 * The desktop live-view lane (plan 08 Task 6.2) and the `desktop.*` RPCs over it, pulled out of
 * `index.ts`. Same cookie, Origin policy and upgrade router as the other lanes. "May this caller
 * see this desktop" is "can they see this chat session", asked of the same `SessionsService.get`
 * the chat RPCs use.
 */
export function createDesktopLane(opts: DesktopLaneOptions): {
  desktopSocket: DesktopVncSocket;
  desktopService: DesktopService;
} {
  const sessionVisible = async (sessionId: string): Promise<boolean> => {
    try {
      await opts.sessionsService.get(sessionId, { withMessages: false });
      return true;
    } catch (err) {
      if (err instanceof EthosError && err.code === 'SESSION_NOT_FOUND') return false;
      throw err;
    }
  };
  const desktopSocket = createDesktopVncSocket({
    ...(opts.registry ? { registry: opts.registry } : {}),
    authenticate: opts.authenticate,
    sessionVisible,
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });
  const desktopService = new DesktopService({
    ...(opts.registry ? { registry: opts.registry } : {}),
    viewers: desktopSocket.viewers,
    sessionVisible,
  });
  return { desktopSocket, desktopService };
}
