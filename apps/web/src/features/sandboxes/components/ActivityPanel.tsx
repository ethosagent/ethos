import { useEffect, useMemo, useRef } from 'react';
import type { SseConnectionState } from '../../../sse';
import { type ActivityItem, groupActivity } from '../lib/activity';
import { useSandboxActivity } from '../lib/useSandboxActivity';

const MONO = { fontFamily: "'Geist Mono', monospace", fontVariantNumeric: 'tabular-nums' } as const;

export interface ActivityLogProps {
  items: readonly ActivityItem[];
  following: boolean;
  pendingCount: number;
  connection: SseConnectionState;
  onPause: () => void;
  onResume: () => void;
}

const CONNECTION: Record<SseConnectionState, { text: string; color: string }> = {
  open: { text: 'live', color: 'var(--text-tertiary)' },
  reconnecting: { text: 'reconnecting…', color: 'var(--warning)' },
  closed: { text: 'disconnected', color: 'var(--error)' },
};

function ExecEnd({ end }: { end: { code: number; durationMs: number } | null }) {
  if (!end) return <span style={{ color: 'var(--text-tertiary)' }}>⏳ running</span>;
  const ok = end.code === 0;
  return (
    <span style={{ color: ok ? 'var(--success)' : 'var(--error)' }}>
      {ok ? '✓' : '✗'} (exit {end.code}, {end.durationMs} ms)
    </span>
  );
}

/** Presentational log; every workspace string is a plain text child (escaped by React). */
export function ActivityLog({
  items,
  following,
  pendingCount,
  connection,
  onPause,
  onResume,
}: ActivityLogProps) {
  const body = useRef<HTMLDivElement>(null);
  const count = items.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the item count changes
  useEffect(() => {
    if (following && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [count, following]);
  const conn = CONNECTION[connection];
  return (
    <div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 6 }}>
        <button
          type="button"
          onClick={following ? onPause : onResume}
          style={{
            background: 'none',
            border: '1px solid var(--border-subtle)',
            borderRadius: 4,
            color: 'var(--text-secondary)',
            fontSize: 12,
            padding: '2px 10px',
            cursor: 'pointer',
          }}
        >
          {following ? 'Pause' : `Follow (${pendingCount} new)`}
        </button>
        <span style={{ fontSize: 11, color: conn.color }}>{conn.text}</span>
      </div>
      <div
        ref={body}
        style={{
          ...MONO,
          maxHeight: 420,
          overflow: 'auto',
          fontSize: 12,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 4,
          padding: '8px 12px',
        }}
      >
        {items.length === 0 ? (
          <div style={{ color: 'var(--text-tertiary)' }}>No activity in this process yet.</div>
        ) : (
          items.map((item) =>
            item.type === 'lifecycle' ? (
              <div key={item.seq} style={{ color: 'var(--text-tertiary)' }}>
                · {item.text}
              </div>
            ) : (
              <div key={item.seq} style={{ margin: '6px 0' }}>
                <div style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                  $ {item.command}
                </div>
                {item.lines.length > 0 ? (
                  <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {item.lines.map((l) =>
                      l.stream === 'stderr' ? (
                        <span key={l.seq} data-stream="stderr" style={{ color: 'var(--error)' }}>
                          <span style={{ color: 'var(--text-tertiary)' }}>! </span>
                          {l.data}
                        </span>
                      ) : (
                        <span
                          key={l.seq}
                          data-stream="stdout"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {l.data}
                        </span>
                      ),
                    )}
                  </pre>
                ) : null}
                <ExecEnd end={item.end} />
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}

/** One workspace's live activity, wired to `useSandboxActivity`. */
export function ActivityPanel({
  sandboxKey,
  onLifecycle,
}: {
  sandboxKey: string;
  /** Called for each lifecycle event (created, restored, hibernated, destroyed, lost). */
  onLifecycle?: () => void;
}) {
  const { state, connection, pause, resume } = useSandboxActivity(sandboxKey, onLifecycle);
  const items = useMemo(() => groupActivity(state.shown), [state.shown]);
  return (
    <ActivityLog
      items={items}
      following={state.following}
      pendingCount={state.pending.length}
      connection={connection}
      onPause={pause}
      onResume={resume}
    />
  );
}
