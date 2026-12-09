import type { MissionsLiveOutput } from '@ethosagent/web-contracts';
import { ORPCError } from '@orpc/server';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { MissionsService } from '../services/missions.service';

// SSE stream for `/sse/missions/:id/live` (plan B2), modelled on `kanban-sse.ts`: a server-side poll
// of `MissionsService.live` every second (the same cadence) that writes one frame
// `{ type: 'live', ...MissionsLiveOutput }` only when the view's digest changes, and a `keepalive`
// event every 15 s so a proxy does not drop an idle stream (`EventSource.onmessage` ignores named
// events). The first frame is sent at once. A mission that does not exist answers 404 before the
// stream opens; one that disappears later ends the stream. Auth is `/sse/*`'s (routes/index.ts): a
// bearer key needs `missions:read` (middleware/dual-auth.ts). Pinned by
// __tests__/routes/mission-sse.test.ts.

export interface MissionSseOptions {
  missions: Pick<MissionsService, 'live'>;
  /** Poll period; default 1000 ms. */
  pollMs?: number;
  /** Keepalive period; default 15000 ms. */
  keepaliveMs?: number;
}

export const MISSION_SSE_POLL_MS = 1_000;
export const MISSION_SSE_KEEPALIVE_MS = 15_000;

const isNotFound = (err: unknown): boolean => err instanceof ORPCError && err.code === 'NOT_FOUND';

export function missionSseRoutes(opts: MissionSseOptions) {
  const app = new Hono();

  app.get('/missions/:id/live', async (c) => {
    const id = c.req.param('id');
    let first: MissionsLiveOutput;
    try {
      first = await opts.missions.live(id);
    } catch (err) {
      if (isNotFound(err)) return c.json({ error: `mission "${id}" does not exist` }, 404);
      throw err;
    }

    return streamSSE(c, async (stream) => {
      let digest = first.digest;
      let busy = false;
      let poll: ReturnType<typeof setInterval> | null = null;
      let keepalive: ReturnType<typeof setInterval> | null = null;
      let finish: () => void = () => {};
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const stop = (): void => {
        if (poll) clearInterval(poll);
        if (keepalive) clearInterval(keepalive);
        finish();
      };
      stream.onAbort(stop);

      await stream.writeSSE({ data: JSON.stringify({ type: 'live', ...first }) });

      poll = setInterval(() => {
        if (busy) return; // a slow read never stacks a second one behind it
        busy = true;
        void (async () => {
          try {
            const next = await opts.missions.live(id);
            if (next.digest === digest) return;
            digest = next.digest;
            await stream.writeSSE({ data: JSON.stringify({ type: 'live', ...next }) });
          } catch (err) {
            // The mission is gone: end the stream. Any other read error is tried again next poll.
            if (isNotFound(err)) {
              stop();
              stream.abort();
            }
          } finally {
            busy = false;
          }
        })();
      }, opts.pollMs ?? MISSION_SSE_POLL_MS);

      keepalive = setInterval(() => {
        void stream.writeSSE({ event: 'keepalive', data: '' });
      }, opts.keepaliveMs ?? MISSION_SSE_KEEPALIVE_MS);

      await done;
    });
  });

  return app;
}
