import type { Context } from 'hono';

// The SSE resume cursor every `/sse/*` route reads (sse.ts, goal-sse.ts,
// kanban-sse.ts, sandbox-sse.ts): the browser's own reconnect sends the
// `Last-Event-ID` header; a remount that already knows its cursor cannot set a
// header on an `EventSource`, so a route may also accept `?lastEventId=`.

/** A non-negative integer cursor, or null when absent or malformed. */
export function parseLastEventId(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** The request's cursor: the header, else (with `query`) the `lastEventId` query parameter. */
export function readLastEventId(c: Context, opts: { query?: boolean } = {}): number | null {
  const header = c.req.header('Last-Event-ID');
  return parseLastEventId(opts.query ? (header ?? c.req.query('lastEventId')) : header);
}
