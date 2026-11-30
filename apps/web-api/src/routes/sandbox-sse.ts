import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { SandboxesService } from '../services/sandboxes.service';
import { readLastEventId } from './sse-cursor';

// `GET /sse/sandboxes/:key/activity` (plan 08 Task 1.5.4): one workspace's
// activity feed, live. Frames are `SandboxActivityEvent` JSON
// (`SandboxActivityEventSchema`, @ethosagent/web-contracts) with `id: <seq>`.
//
//   - Resume: `Last-Event-ID` (the browser's reconnect) or `?lastEventId=`
//     (an explicit remount) replays `since(seq)`; a cold connect gets the
//     last `COLD_TAIL` events. `seq` only increases per feed, so the cursor is
//     safe across reconnects.
//   - Push, not poll: the route subscribes BEFORE replaying. A live event only
//     wakes one drain loop, which writes `since(lastSent)` from the feed, so
//     nothing is lost or doubled and no backlog builds up in this process. A
//     client that falls behind the feed's ring buffer gets what the buffer
//     still holds; its `Last-Event-ID` still resumes from there.
//   - One writer: the drain loop also writes the heartbeat (a `: keepalive`
//     comment every `heartbeatMs`, default 15 s), which starts only after the
//     replay and only if the client is still connected. `stream.onAbort`
//     unsubscribes, stops the heartbeat and ends the handler.
//   - Visibility and scrub are the service's (sandboxes.service.ts): the
//     operator may watch any key, and every frame is re-scrubbed with the
//     bound secrets. Auth is `/sse/*`'s: the `sandboxes` namespace has no
//     `SCOPE_MAP` entry, so a Bearer key is refused (middleware/dual-auth.ts).
//   - No runtime borrowed: 503 before the stream opens (the browser stops).
//
// Pinned by `__tests__/routes/sandbox-sse.test.ts`.

export const COLD_TAIL = 200;

export interface SandboxSseOptions {
  sandboxes: SandboxesService;
  heartbeatMs?: number;
}

export function sandboxSseRoutes(opts: SandboxSseOptions) {
  const app = new Hono();

  app.get('/sandboxes/:key/activity', async (c) => {
    const key = c.req.param('key');
    const cursor = readLastEventId(c, { query: true });
    // Throws NOT_CONFIGURED (503 via the error envelope) when no runtime is borrowed.
    const feed = await opts.sandboxes.activityStream(key);

    return streamSSE(c, async (stream) => {
      let aborted = false;
      let dirty = false;
      let beat = false;
      let wake: (() => void) | undefined;
      const poke = () => {
        const w = wake;
        wake = undefined;
        w?.();
      };
      stream.onAbort(() => {
        aborted = true;
        poke();
      });
      const unsubscribe = feed.subscribe(() => {
        dirty = true;
        poke();
      });
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let lastSent = cursor ?? 0;
      const write = async (e: { seq: number }) => {
        await stream.writeSSE({ id: String(e.seq), data: JSON.stringify(e) });
        lastSent = e.seq;
      };
      try {
        for (const e of cursor === null ? feed.tail(COLD_TAIL) : feed.since(cursor)) {
          if (aborted) return;
          await write(e);
        }
        if (aborted) return;
        heartbeat = setInterval(() => {
          beat = true;
          poke();
        }, opts.heartbeatMs ?? 15_000);
        heartbeat.unref?.();
        while (!aborted) {
          if (!dirty && !beat)
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          if (aborted) break;
          if (beat) {
            beat = false;
            await stream.write(': keepalive\n\n');
          }
          if (dirty) {
            dirty = false;
            for (const e of feed.since(lastSent)) {
              if (aborted) break;
              await write(e);
            }
          }
        }
      } catch {
        // A failed write means the client is gone: fall through to the teardown.
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe();
      }
    });
  });

  return app;
}
