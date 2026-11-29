import {
  type ActivityEvent,
  ActivityEventSchema,
  type SandboxActivityEvent,
  SandboxActivityEventSchema,
  type SseEvent,
  SseEventSchema,
} from '@ethosagent/web-contracts';

// Thin wrapper around the browser's native EventSource for the chat /
// approval / push-notification stream. Two responsibilities:
//
//   1. Parse every `data:` line through the shared Zod schema so handlers
//      see fully-typed `SseEvent`s — drift between server and client
//      surfaces here as a runtime parse error rather than silent type
//      confusion.
//
//   2. Surface the `id:` line (the buffer seq) so callers can resume
//      cleanly. The browser already echoes the last seen id on reconnect
//      via `Last-Event-ID`; the app rarely needs to read it directly, but
//      tests + multi-tab debugging do.
//
// The browser handles reconnect-on-drop natively. We intentionally do NOT
// add a custom keepalive layer (the praxis-stack pivot deleted that work
// for SSE; see plan/phases/26-web-ui.md "Findings deleted by stack pivot").
//
// Connection sharing: a single chat page has several independent consumers
// (useChat, useDrawerStream, usePushEventToasts, StatusBar, Activity) that
// each subscribe to the same session. Opening one EventSource per call
// would exhaust the browser's ~6-per-origin HTTP/1.1 connection pool and
// stall every REST/RPC fetch behind the duplicates. So all subscribers for
// a given session share ONE underlying EventSource, fanned out in-process
// and reference-counted.
//
// Two stream families use that same machinery: `/sse/sessions/:id` (one
// session's events, bare `SseEvent` frames) and `/sse/activity` (every
// session's events on one connection, `ActivityEvent` envelopes). They
// differ only in URL, payload schema and registry key, so the pooling lives in
// `subscribeShared` below and each family is a thin wrapper over it.

/**
 * W2 (ux-feedback plan) — where the shared EventSource stands.
 *   `open`         — the stream is delivering.
 *   `reconnecting` — dropped (or not yet opened); the browser is retrying.
 *   `closed`       — the browser gave up (`readyState === CLOSED`); only a
 *                    fresh subscribe reopens it.
 */
export type SseConnectionState = 'open' | 'reconnecting' | 'closed';

export interface StreamSubscriberOptions<T> {
  /** Override the URL base. Defaults to same-origin. */
  apiBase?: string;
  /** Resume cursor — server replays everything with `seq > sinceSeq`. */
  sinceSeq?: number;
  /** Called for every event the server sends. Errors thrown here propagate
   *  to `onError`. */
  onEvent: (event: T, seq: number) => void;
  /** Connection-level errors (parse failures, dropped sockets). The
   *  EventSource will keep trying to reconnect even after these — return
   *  `'close'` from this handler to abort. Returning anything else (or
   *  nothing) keeps the stream open. */
  onError?: (err: unknown) => 'close' | undefined;
  /**
   * W2 — connection-state changes for the SHARED socket. Called once with the
   * current state on subscribe, then on every transition, so a surface can say
   * `reconnecting…` instead of silently missing events.
   */
  onConnectionState?: (state: SseConnectionState) => void;
}

export type SseSubscriberOptions = StreamSubscriberOptions<SseEvent>;
export interface ActivitySubscriberOptions extends StreamSubscriberOptions<ActivityEvent> {
  /**
   * Optional registry-key suffix. A caller that must not share the common
   * connection for this scope (so its own `sinceSeq` is honoured and it
   * is unaffected by another subscriber's) passes a distinct channel; callers
   * with the same channel still share one connection. Omitted = unchanged.
   */
  channel?: string;
}

export interface SseSubscription {
  close(): void;
  /** Last seq the client observed. Useful for debugging mid-flight resume. */
  readonly lastSeq: number;
  /** W2 — the shared socket's current state. */
  readonly connectionState: SseConnectionState;
}

interface Subscriber<T> {
  onEvent: (event: T, seq: number) => void;
  onError?: (err: unknown) => 'close' | undefined;
  onConnectionState?: (state: SseConnectionState) => void;
}

interface SharedConnection<T> {
  source: EventSource;
  subscribers: Set<Subscriber<T>>;
  lastSeq: number;
  connectionState: SseConnectionState;
}

// Keyed by `${base}|${sessionId}` / `${base}|activity|${scope}` so a
// differing apiBase doesn't collide (in practice all callers use the
// default). One registry per stream family keeps the payload types honest
// without a cast. Module-local state is fine — this file only ever runs in
// a single React app instance.
const sessionConnections = new Map<string, SharedConnection<SseEvent>>();
const activityConnections = new Map<string, SharedConnection<ActivityEvent>>();
const sandboxConnections = new Map<string, SharedConnection<SandboxActivityEvent>>();

/**
 * Open the SSE stream for a session. Returns immediately with a handle the
 * caller `close()`s when their UI unmounts.
 *
 * All subscribers for the same session share one EventSource. The first
 * subscriber opens it (using its `sinceSeq` for the `lastEventId` query
 * param); later subscribers attach to the live connection and receive
 * events from the current point forward — they do NOT get a replay of
 * events emitted before they joined. That's acceptable here because every
 * caller is a live consumer, not a resume-from-cursor reader.
 */
export function subscribeToSession(sessionId: string, opts: SseSubscriberOptions): SseSubscription {
  const base = opts.apiBase ?? import.meta.env.VITE_API_URL ?? '';
  return subscribeShared(
    sessionConnections,
    `${base}|${sessionId}`,
    () => new URL(`${base}/sse/sessions/${sessionId}`, window.location.origin),
    (json) => SseEventSchema.parse(json),
    opts,
  );
}

/**
 * Open the merged activity stream — every session's events on ONE
 * connection, optionally narrowed to a single agent.
 *
 * `personalityId === null` is the global feed (the `?personalityId=` param
 * is omitted entirely). Because scoping happens server-side, a per-agent
 * view costs the same single connection as the global one no matter how
 * many sessions that agent has, so nothing here fans out per session.
 *
 * Unlike `/sse/sessions/:id`, this stream sends no leading `stream_meta`
 * frame: every frame carries an `id:` and is a real `ActivityEvent`, and
 * the seq is the activity buffer's own counter, unrelated to any session's.
 */
export function subscribeToActivity(
  personalityId: string | null,
  opts: ActivitySubscriberOptions,
): SseSubscription {
  const base = opts.apiBase ?? import.meta.env.VITE_API_URL ?? '';
  return subscribeShared(
    activityConnections,
    `${base}|activity|${personalityId ?? 'global'}${opts.channel ? `|${opts.channel}` : ''}`,
    () => {
      const url = new URL(`${base}/sse/activity`, window.location.origin);
      if (personalityId) url.searchParams.set('personalityId', personalityId);
      return url;
    },
    (json) => ActivityEventSchema.parse(json),
    opts,
  );
}

/**
 * Open one sandbox workspace's live activity feed (`/sse/sandboxes/:key/activity`, plan 08
 * Task 1.5.4). Frames are parsed with `SandboxActivityEventSchema`; a malformed frame goes to
 * `onError` and the stream stays open (`subscribeShared`). A cold connect replays the server's
 * recent tail; `sinceSeq` resumes after a known seq. Subscribers of one key share a socket.
 */
export function subscribeToSandboxActivity(
  key: string,
  opts: StreamSubscriberOptions<SandboxActivityEvent>,
): SseSubscription {
  const base = opts.apiBase ?? import.meta.env.VITE_API_URL ?? '';
  return subscribeShared(
    sandboxConnections,
    `${base}|sandbox|${key}`,
    () =>
      new URL(`${base}/sse/sandboxes/${encodeURIComponent(key)}/activity`, window.location.origin),
    (json) => SandboxActivityEventSchema.parse(json),
    opts,
  );
}

function subscribeShared<T>(
  registry: Map<string, SharedConnection<T>>,
  key: string,
  buildUrl: () => URL,
  parse: (json: unknown) => T,
  opts: StreamSubscriberOptions<T>,
): SseSubscription {
  const subscriber: Subscriber<T> = {
    onEvent: opts.onEvent,
    onError: opts.onError,
    onConnectionState: opts.onConnectionState,
  };

  let conn = registry.get(key);
  if (!conn) {
    const url = buildUrl();
    if (opts.sinceSeq && opts.sinceSeq > 0) {
      // EventSource doesn't let us set request headers, so encode the
      // resume hint as a query param. The server reads `Last-Event-ID` for
      // browser-driven reconnects; this is the explicit-resume escape
      // hatch (e.g. a remount that already knows its cursor).
      url.searchParams.set('lastEventId', String(opts.sinceSeq));
    }

    const source = new EventSource(url.toString(), { withCredentials: true });
    const created: SharedConnection<T> = {
      source,
      subscribers: new Set([subscriber]),
      lastSeq: opts.sinceSeq ?? 0,
      // Not yet open — the browser is connecting, which the three-state
      // vocabulary spells `reconnecting` (StatusBar draws it as the amber
      // "connecting" dot either way).
      connectionState: 'reconnecting',
    };
    registry.set(key, created);
    conn = created;

    const setConnectionState = (next: SseConnectionState) => {
      if (created.connectionState === next) return;
      created.connectionState = next;
      for (const sub of [...created.subscribers]) {
        try {
          sub.onConnectionState?.(next);
        } catch {
          // A state observer throwing must not break fan-out to the others.
        }
      }
    };

    source.onopen = () => setConnectionState('open');

    source.onmessage = (raw) => {
      // A frame IS the connection working — belt-and-braces for environments
      // whose EventSource never fires `onopen`.
      setConnectionState('open');
      const seq = raw.lastEventId ? Number(raw.lastEventId) : created.lastSeq + 1;
      let parsed: T;
      try {
        const json = JSON.parse(raw.data) as unknown;
        parsed = parse(json);
      } catch (err) {
        // A bad event is surfaced but the stream stays open — the browser's
        // auto-reconnect would re-fire on drop, but a one-off parse error
        // shouldn't tear down a working subscription. A subscriber asking to
        // `'close'` only detaches itself; the shared socket survives for the
        // others.
        //
        // The replay cursor still advances past the frame when the server
        // stamped one (`id:` line): the frame WAS delivered, just not
        // understood by this build (a newer server's event type), and resuming
        // from before it would replay every event after it as duplicates on
        // reconnect. A frame with no `id:` synthesises nothing here.
        if (raw.lastEventId) created.lastSeq = seq;
        for (const sub of [...created.subscribers]) {
          if (sub.onError?.(err) === 'close') created.subscribers.delete(sub);
        }
        closeIfEmpty(registry, key, created);
        return;
      }
      created.lastSeq = seq;
      for (const sub of [...created.subscribers]) {
        try {
          sub.onEvent(parsed, seq);
        } catch (err) {
          // One subscriber throwing must not break fan-out to the others.
          if (sub.onError?.(err) === 'close') created.subscribers.delete(sub);
        }
      }
      closeIfEmpty(registry, key, created);
    };

    source.onerror = (err) => {
      // The browser retries a dropped socket on its own; CLOSED (readyState 2
      // per the EventSource spec — the numeric literal so a test double
      // without the static constant compares correctly) means it gave up, and
      // only a fresh subscribe reopens it.
      setConnectionState(source.readyState === 2 ? 'closed' : 'reconnecting');
      for (const sub of [...created.subscribers]) {
        if (sub.onError?.(err) === 'close') created.subscribers.delete(sub);
      }
      closeIfEmpty(registry, key, created);
    };
  } else {
    conn.subscribers.add(subscriber);
  }

  const shared = conn;
  // A late subscriber joins mid-life: tell it where the socket already stands
  // so it never renders a state it merely missed the transition into.
  try {
    subscriber.onConnectionState?.(shared.connectionState);
  } catch {
    // Same fail-open rule as fan-out above.
  }
  return {
    close: () => {
      shared.subscribers.delete(subscriber);
      closeIfEmpty(registry, key, shared);
    },
    get lastSeq() {
      return shared.lastSeq;
    },
    get connectionState() {
      return shared.connectionState;
    },
  };
}

/** Tear down the real EventSource once the last subscriber has left. A
 *  subsequent subscribe re-opens it. */
function closeIfEmpty<T>(
  registry: Map<string, SharedConnection<T>>,
  key: string,
  conn: SharedConnection<T>,
): void {
  if (conn.subscribers.size > 0) return;
  conn.source.close();
  // Only drop the entry if it's still the live one for this key — a
  // re-subscribe during teardown could already have replaced it.
  if (registry.get(key) === conn) registry.delete(key);
}
