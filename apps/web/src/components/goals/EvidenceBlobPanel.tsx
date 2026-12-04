import type { ReactNode } from 'react';

// The side panel of the evidence page: one blob as monospace TEXT. Evidence is worker-influenced, so the
// body is a React text child (never HTML); `EvidencePage` tests pin "renders hostile evidence as text".

export type BlobState =
  | { status: 'loading' }
  | { status: 'ok'; mime: string; text: string; redacted: boolean; truncated: boolean }
  | { status: 'error'; httpStatus: number | null; message: string };

const MONO = "'Geist Mono', monospace";
const NOTE = { fontSize: 12, color: 'var(--warning)', marginBottom: 6 } as const;

export function EvidenceBlobPanel({
  blob,
  onClose,
}: {
  blob: BlobState;
  onClose(): void;
}): ReactNode {
  return (
    <aside
      data-testid="evidence-blob"
      style={{
        borderLeft: '1px solid var(--border-subtle)',
        padding: '0 0 0 16px',
        minWidth: 0,
        flex: 1,
      }}
    >
      <button
        type="button"
        onClick={onClose}
        style={{
          background: 'none',
          border: 'none',
          color: 'var(--text-tertiary)',
          cursor: 'pointer',
          fontSize: 12,
          padding: 0,
          marginBottom: 8,
        }}
      >
        Close
      </button>
      {blob.status === 'loading' && (
        <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>Loading…</div>
      )}
      {blob.status === 'error' && (
        <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          {blob.httpStatus === 410
            ? 'This evidence was purged (ethos goals evidence prune). The row is kept; its content is no longer served.'
            : blob.message}
        </div>
      )}
      {blob.status === 'ok' && (
        <>
          {blob.redacted && (
            <div style={NOTE}>
              A secret pattern was redacted here. This blob is operator-only: do not share it.
            </div>
          )}
          {blob.truncated && (
            <div style={NOTE}>Content truncated: only the first part is stored or shown.</div>
          )}
          <pre
            style={{
              margin: 0,
              fontFamily: MONO,
              fontSize: 12,
              color: 'var(--text-primary)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: 480,
              overflowY: 'auto',
            }}
          >
            {blob.text}
          </pre>
        </>
      )}
    </aside>
  );
}
