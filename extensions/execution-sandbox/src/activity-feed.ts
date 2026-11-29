// The per-workspace activity feed (plan 08 Task 1.5.1): what happened in a
// sandbox, in memory, bounded, scrubbed. The composition root builds ONE feed
// per runtime (packages/wiring/src/compose-sandbox.ts) and hands it to every
// lifecycle manager (`SandboxManagerOptions.activity`). The manager records
// its own lifecycle into it as typed entries (`lifecycle`, called from
// `manager.ts` `event()` and `markLost`); the backend records exec start,
// output and end after its secret scrubber (`backend.ts`). Everything else
// reads through `ActivityReader`. Only manager.ts and backend.ts record:
// pinned by `__tests__/single-owner.test.ts` ("activity recorder").
//
//   - Second scrub pass: `redactString` on every `command` and output line on
//     append (`ActivityFeed.record`). Pattern redaction is best-effort, a
//     limitation, not a guarantee; the guarantee for bound secrets is the
//     backend's `createInjectedScrubber`.
//   - Bounded: at most `bufferLines()` events per key (read on every append,
//     so a lowered value trims on the next append), each output line at most
//     `ACTIVITY_LINE_MAX` characters (cut with `…`), at most
//     `ACTIVITY_MAX_KEYS` keys (the least recently appended is dropped).
//     Pinned by `__tests__/activity-feed.test.ts`.
//   - In memory only: a restart empties it. The durable record is the
//     ledger's `sandbox_events`.
//
// `seq` is one counter per feed, so it is global and monotonic across every
// key and provider, and survives a key's eviction (a reconnecting reader
// never sees a seq go backwards).

import { redactString } from '@ethosagent/safety-redact';
import type { HibernateMode, SecretsResolver } from '@ethosagent/types';
import { preparedScrub, resolveBoundValues } from './secret-scrub';

/** Characters per output line; a longer line is cut and ends in `…`. */
export const ACTIVITY_LINE_MAX = 4096;
/** Workspace keys the feed holds at once. */
export const ACTIVITY_MAX_KEYS = 64;
/** `execution.sandbox.activity.bufferLines` bounds and default (mirrored in @ethosagent/config). */
export const ACTIVITY_BUFFER_DEFAULT = 500;

export const SANDBOX_ACTIVITY_KINDS = [
  'created',
  'restored',
  'hibernated',
  'destroyed',
  'lost',
  'seed',
  'exec-start',
  'exec-chunk',
  'exec-end',
] as const;

/** One entry as recorded, before the feed stamps it. */
export type SandboxActivityEntry =
  | { kind: 'created' }
  | { kind: 'restored'; mode: 'filesystem' | 'memory' }
  | { kind: 'hibernated'; performed: HibernateMode; reason: string }
  | { kind: 'destroyed'; reason: string }
  | { kind: 'lost'; reason: string }
  /** A seed step (`seed_clone`, `seed_fetch`, `seed_capture`, `seed_capture_refused`); no output. */
  | { kind: 'seed'; step: string; ok: boolean }
  | { kind: 'exec-start'; command: string; workspaceKey: string }
  /** One output line (`\n` kept when the line was complete); `exec` is the exec-start's seq. */
  | { kind: 'exec-chunk'; exec: number; stream: 'stdout' | 'stderr'; data: string }
  | { kind: 'exec-end'; exec: number; code: number; durationMs: number };

export type SandboxActivityEvent = SandboxActivityEntry & { seq: number; ts: number; key: string };

/** What every consumer of the feed gets. */
export interface ActivityReader {
  /** The last `n` events for the key, oldest first. */
  tail(key: string, n: number): SandboxActivityEvent[];
  /** Every held event for the key with `seq` greater than `seq`, oldest first. */
  since(key: string, seq: number): SandboxActivityEvent[];
  /** Deliver each new event for the key, in order; returns the unsubscribe. */
  subscribe(key: string, fn: (e: SandboxActivityEvent) => void): () => void;
  /** Live subscriptions for the key (the SSE route's abort test reads it). */
  listeners(key: string): number;
}

/** Handed to the manager's lifecycle code and to the backend only. */
export interface ActivityRecorder {
  /** Append; returns the stamped event (an `exec-chunk` returns the last complete line's, or null). */
  record(
    key: string,
    entry: Exclude<SandboxActivityEntry, { kind: 'exec-chunk' }>,
  ): SandboxActivityEvent;
  record(key: string, entry: SandboxActivityEntry): SandboxActivityEvent | null;
}

export interface ActivityFeedOptions {
  /** Live `bufferLines` (S15), read on every append. */
  bufferLines?: () => number;
  clock?: () => number;
  /** Fired once per lifecycle event the feed records (observability's `sandbox.lifecycle`). */
  onLifecycle?: (key: string, entry: SandboxActivityEntry) => void;
}

const clampBuffer = (n: number) =>
  Number.isFinite(n) ? Math.min(5000, Math.max(50, Math.floor(n))) : ACTIVITY_BUFFER_DEFAULT;

/** Characters past `ACTIVITY_LINE_MAX` kept for `redactString`, so a token at the cut still matches. */
const REDACT_MARGIN = 256;

function cutLine(s: string): string {
  return s.length > ACTIVITY_LINE_MAX ? `${s.slice(0, ACTIVITY_LINE_MAX - 1)}…` : s;
}

export class ActivityFeed implements ActivityReader, ActivityRecorder {
  private readonly keys = new Map<string, SandboxActivityEvent[]>();
  private readonly subs = new Map<string, Set<(e: SandboxActivityEvent) => void>>();
  /** Partial output lines, per `key\0exec\0stream`. */
  private readonly carry = new Map<string, string>();
  private seq = 0;
  private readonly clock: () => number;

  constructor(private readonly opts: ActivityFeedOptions = {}) {
    this.clock = opts.clock ?? Date.now;
  }

  /** The manager's choke point: one lifecycle entry, recorded and handed to `onLifecycle`. */
  lifecycle(key: string, entry: SandboxActivityEntry): void {
    this.record(key, entry);
    this.opts.onLifecycle?.(key, entry);
  }

  record(
    key: string,
    entry: Exclude<SandboxActivityEntry, { kind: 'exec-chunk' }>,
  ): SandboxActivityEvent;
  record(key: string, entry: SandboxActivityEntry): SandboxActivityEvent | null;
  record(key: string, entry: SandboxActivityEntry): SandboxActivityEvent | null {
    if (entry.kind === 'exec-start') {
      return this.append(key, { ...entry, command: redactString(entry.command) });
    }
    if (entry.kind === 'exec-chunk') return this.chunk(key, entry);
    if (entry.kind === 'exec-end') {
      for (const stream of ['stdout', 'stderr'] as const) this.flushCarry(key, entry.exec, stream);
    }
    return this.append(key, entry);
  }

  tail(key: string, n: number): SandboxActivityEvent[] {
    const list = this.keys.get(key) ?? [];
    return n <= 0 ? [] : list.slice(-n);
  }

  since(key: string, seq: number): SandboxActivityEvent[] {
    return (this.keys.get(key) ?? []).filter((e) => e.seq > seq);
  }

  subscribe(key: string, fn: (e: SandboxActivityEvent) => void): () => void {
    const set = this.subs.get(key) ?? new Set();
    set.add(fn);
    this.subs.set(key, set);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.subs.get(key) === set) this.subs.delete(key);
    };
  }

  listeners(key: string): number {
    return this.subs.get(key)?.size ?? 0;
  }

  private chunk(
    key: string,
    entry: Extract<SandboxActivityEntry, { kind: 'exec-chunk' }>,
  ): SandboxActivityEvent | null {
    const id = `${key}\0${entry.exec}\0${entry.stream}`;
    const parts = ((this.carry.get(id) ?? '') + entry.data).split('\n');
    const rest = parts.pop() ?? '';
    let last: SandboxActivityEvent | null = null;
    for (const line of parts) last = this.line(key, entry, `${line}\n`);
    // An overlong partial line is emitted cut now; the rest of it is dropped up to its newline.
    if (rest.length > ACTIVITY_LINE_MAX) {
      last = this.line(key, entry, rest);
      this.carry.set(id, '');
    } else if (rest === '') this.carry.delete(id);
    else this.carry.set(id, rest);
    return last;
  }

  private flushCarry(key: string, exec: number, stream: 'stdout' | 'stderr'): void {
    const id = `${key}\0${exec}\0${stream}`;
    const rest = this.carry.get(id);
    this.carry.delete(id);
    if (rest) this.line(key, { exec, stream }, rest);
  }

  private line(
    key: string,
    at: { exec: number; stream: 'stdout' | 'stderr' },
    data: string,
  ): SandboxActivityEvent {
    const nl = data.endsWith('\n');
    // Clip before the redaction pass, so a huge newline-free chunk never runs the pattern set
    // over megabytes; the margin lets a token cut at the boundary still be seen whole.
    const raw = nl ? data.slice(0, -1) : data;
    const text = cutLine(redactString(raw.slice(0, ACTIVITY_LINE_MAX + REDACT_MARGIN)));
    return this.append(key, {
      kind: 'exec-chunk',
      exec: at.exec,
      stream: at.stream,
      data: nl ? `${text}\n` : text,
    });
  }

  private append(key: string, entry: SandboxActivityEntry): SandboxActivityEvent {
    const event = { ...entry, seq: ++this.seq, ts: this.clock(), key } as SandboxActivityEvent;
    const list = this.keys.get(key) ?? [];
    // Re-inserted, so Map order is least recently appended first.
    this.keys.delete(key);
    list.push(event);
    const cap = clampBuffer(this.opts.bufferLines?.() ?? ACTIVITY_BUFFER_DEFAULT);
    if (list.length > cap) list.splice(0, list.length - cap);
    this.keys.set(key, list);
    while (this.keys.size > ACTIVITY_MAX_KEYS) {
      const oldest = this.keys.keys().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
    for (const fn of [...(this.subs.get(key) ?? [])]) fn(event);
    return event;
  }
}

/**
 * `feed` with every `command` and output `data` scrubbed again with `scrub` (the edge pass for a
 * value bound after the line was recorded). Lifecycle events pass through unchanged.
 */
export function scrubbedReader(
  feed: ActivityReader,
  scrub: (text: string) => string,
): ActivityReader {
  const clean = (e: SandboxActivityEvent): SandboxActivityEvent => {
    if (e.kind === 'exec-chunk') return { ...e, data: scrub(e.data) };
    if (e.kind === 'exec-start') return { ...e, command: scrub(e.command) };
    return e;
  };
  return {
    tail: (key, n) => feed.tail(key, n).map(clean),
    since: (key, seq) => feed.since(key, seq).map(clean),
    subscribe: (key, fn) => feed.subscribe(key, (e) => fn(clean(e))),
    listeners: (key) => feed.listeners(key),
  };
}

/**
 * The one reader every edge consumer uses (`ethos sandbox tail|show`, `sandboxes.activityTail`,
 * the SSE stream, inspect's `activity` op): the bound values (`execution.sandbox.env`) resolved
 * and sorted once for this call or stream, then `scrubbedReader`. The record-time scrub
 * (backend.ts `createInjectedScrubber`) stays the guarantee; this is the second pass.
 */
export async function scrubbedActivity(
  feed: ActivityReader,
  boundEnv: Readonly<Record<string, string>>,
  secrets: SecretsResolver,
): Promise<ActivityReader> {
  return scrubbedReader(feed, preparedScrub(await resolveBoundValues(boundEnv, secrets)));
}
