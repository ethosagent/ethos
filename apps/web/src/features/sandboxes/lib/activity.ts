import type { SandboxActivityEvent } from '@ethosagent/web-contracts';

// Pure logic for the sandbox activity panel (plan 08 Task 1.5.4), kept out of
// the components so it is testable without a DOM: grouping exec output under
// its `exec-start`, the follow/pause buffer, and `ls -la` parsing for the
// read-only file browser. All text is the workspace's own output (untrusted):
// components render it as plain text, never HTML.

export interface ExecGroup {
  type: 'exec';
  /** The `exec-start` seq; every chunk and the end carry it as `exec`. */
  seq: number;
  ts: number;
  command: string;
  lines: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }>;
  end: { code: number; durationMs: number } | null;
}

export interface LifecycleItem {
  type: 'lifecycle';
  seq: number;
  ts: number;
  text: string;
}

export type ActivityItem = ExecGroup | LifecycleItem;

/** One lifecycle event as a short line (the CLI's `formatActivity` wording). */
export function lifecycleText(e: SandboxActivityEvent): string | null {
  switch (e.kind) {
    case 'created':
      return 'created';
    case 'restored':
      return `restored (${e.mode})`;
    case 'hibernated':
      return `hibernated (${e.reason}, ${e.performed})`;
    case 'destroyed':
    case 'lost':
      return `${e.kind} (${e.reason})`;
    case 'seed':
      return `${e.step} ${e.ok ? 'ok' : 'failed'}`;
    default:
      return null;
  }
}

/**
 * Events in strictly ascending seq order with no duplicates (what `FollowState.shown` holds:
 * `followReducer` is the one place that sorts and dedupes) → items, output grouped under its
 * exec. A chunk whose `exec-start` fell out of the buffer gets a group with an empty command.
 */
export function groupActivity(events: readonly SandboxActivityEvent[]): ActivityItem[] {
  const items: ActivityItem[] = [];
  const groups = new Map<number, ExecGroup>();
  const groupFor = (exec: number, ts: number): ExecGroup => {
    const have = groups.get(exec);
    if (have) return have;
    const g: ExecGroup = { type: 'exec', seq: exec, ts, command: '', lines: [], end: null };
    groups.set(exec, g);
    items.push(g);
    return g;
  };
  for (const e of events) {
    if (e.kind === 'exec-start') {
      const g = groupFor(e.seq, e.ts);
      g.command = e.command;
    } else if (e.kind === 'exec-chunk') {
      groupFor(e.exec, e.ts).lines.push({ seq: e.seq, stream: e.stream, data: e.data });
    } else if (e.kind === 'exec-end') {
      groupFor(e.exec, e.ts).end = { code: e.code, durationMs: e.durationMs };
    } else {
      const text = lifecycleText(e);
      if (text) items.push({ type: 'lifecycle', seq: e.seq, ts: e.ts, text });
    }
  }
  // An orphan group takes its exec-start's (older) seq, so it can land after a later lifecycle.
  return items.sort((a, b) => a.seq - b.seq);
}

/** Events the panel keeps on screen; the server's buffer is `execution.sandbox.activity.bufferLines`. */
export const PANEL_MAX_EVENTS = 5000;

/** The panel's buffer: what is shown, and what arrived while paused. */
export interface FollowState {
  following: boolean;
  shown: SandboxActivityEvent[];
  pending: SandboxActivityEvent[];
  /** Highest seq received (shown or pending): the reconnect cursor. */
  lastSeq: number;
  /** Most events `shown` (and `pending`) keep; the oldest are dropped. */
  max: number;
}

export const initialFollow: FollowState = {
  following: true,
  shown: [],
  pending: [],
  lastSeq: 0,
  max: PANEL_MAX_EVENTS,
};

export type FollowAction =
  | { type: 'events'; events: readonly SandboxActivityEvent[] }
  | { type: 'pause' }
  | { type: 'resume' };

const cap = (list: SandboxActivityEvent[], max: number): SandboxActivityEvent[] =>
  list.length > max ? list.slice(-max) : list;

/**
 * Follow: new events show at once. Paused: they wait in `pending`; resume flushes them.
 * The only dedupe (anything at or below `lastSeq` is dropped) and the only trim live here.
 */
export function followReducer(state: FollowState, action: FollowAction): FollowState {
  switch (action.type) {
    case 'events': {
      const incoming = action.events;
      let ordered = incoming;
      for (let i = 1; i < incoming.length; i++) {
        if ((incoming[i - 1]?.seq ?? 0) > (incoming[i]?.seq ?? 0)) {
          ordered = [...incoming].sort((a, b) => a.seq - b.seq);
          break;
        }
      }
      let cursor = state.lastSeq;
      const fresh: SandboxActivityEvent[] = [];
      for (const e of ordered) {
        if (e.seq <= cursor) continue;
        cursor = e.seq;
        fresh.push(e);
      }
      if (fresh.length === 0) return state;
      return state.following
        ? { ...state, shown: cap([...state.shown, ...fresh], state.max), lastSeq: cursor }
        : { ...state, pending: cap([...state.pending, ...fresh], state.max), lastSeq: cursor };
    }
    case 'pause':
      return state.following ? { ...state, following: false } : state;
    case 'resume':
      return {
        ...state,
        following: true,
        shown: cap([...state.shown, ...state.pending], state.max),
        pending: [],
      };
  }
}

export interface LsEntry {
  name: string;
  /** `d` directory, `l` symlink, `-` file, anything else as `ls` printed it. */
  type: string;
  size: number | null;
  /** The raw `ls -la` line, for a tooltip. */
  raw: string;
}

/**
 * `ls -la -- <path>` output → entries, skipping `total`, `.` and `..`. A symlink's name drops
 * its ` -> target`. Lines that do not have the nine `ls -l` columns are skipped.
 */
export function parseLs(text: string): LsEntry[] {
  const out: LsEntry[] = [];
  for (const raw of text.split('\n')) {
    if (raw === '' || raw.startsWith('total ')) continue;
    const m = /^(\S)\S*\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s(.+)$/.exec(raw);
    if (!m) continue;
    const type = m[1] ?? '-';
    let name = m[3] ?? '';
    if (type === 'l') name = name.split(' -> ')[0] ?? name;
    if (name === '.' || name === '..') continue;
    out.push({ name, type, size: m[2] === undefined ? null : Number(m[2]), raw });
  }
  return out;
}

/** `dir` + `name`, both absolute-path pieces; never produces `..` (the server refuses it anyway). */
export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

/** The parent of an absolute path, never above `root`. */
export function parentPath(path: string, root: string): string {
  if (path === root) return root;
  const up = path.slice(0, path.lastIndexOf('/')) || '/';
  return up.length < root.length ? root : up;
}
