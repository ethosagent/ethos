import type { EvidenceRowWire } from '@ethosagent/web-contracts';
import { Button } from 'antd';
import { type CSSProperties, type ReactNode, useState } from 'react';

// The decision screen for a goal parked in `needs_review`. Stacked rows, not Card primitives (DESIGN.md
// "Cards earn existence"): a hairline between rows, mono for ids. It is presentational; `GoalDetail`
// supplies the data (`goals.review.get`) and the mutation (`goals.review.decide`). Only what did not pass is
// listed: the person is deciding about those.

type ReviewData = {
  reason: string;
  attemptN: number;
  verdict: {
    score: number;
    perCriterion: Array<{ id: string; status?: string; pass?: boolean; evidence: string }>;
  } | null;
  evidence: Array<Pick<EvidenceRowWire, 'id' | 'kind' | 'producer' | 'bytes'>>;
  /** A retry is recorded and waits for a host: no decision is offered again. */
  pendingRetry: boolean;
};

export type ReviewDecisionKind = 'accept' | 'reject' | 'retry';

export interface ReviewPanelProps {
  review: ReviewData;
  maxAttempts: number;
  busy: boolean;
  onDecide(a: { kind: ReviewDecisionKind; note: string }): void;
}

const MONO = "'Geist Mono', monospace";

const LABEL: CSSProperties = {
  fontSize: 10,
  fontWeight: 500,
  color: 'var(--text-tertiary)',
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
};

const STATUS_TONE: Record<string, string> = {
  fail: 'var(--error)',
  contested: 'var(--warning)',
  unverifiable: 'var(--warning)',
};

function Chip({ children, tone }: { children: ReactNode; tone: string }) {
  return (
    <span
      style={{
        display: 'inline-flex',
        padding: '1px 8px',
        borderRadius: 'var(--radius-full)',
        fontSize: 11,
        fontWeight: 500,
        color: tone,
        background: `color-mix(in srgb, ${tone} 15%, transparent)`,
      }}
    >
      {children}
    </span>
  );
}

export function ReviewPanel(p: ReviewPanelProps): ReactNode {
  const { review } = p;
  const [note, setNote] = useState('');
  const [confirmReject, setConfirmReject] = useState(false);
  const open = (review.verdict?.perCriterion ?? []).filter((c) => c.status !== 'pass');
  const noAttemptsLeft = review.attemptN >= p.maxAttempts;

  return (
    <div data-testid="review-panel" style={{ padding: '16px 32px 0 32px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={LABEL}>Needs your decision</span>
        <span style={{ fontFamily: MONO, fontSize: 12, color: 'var(--text-tertiary)' }}>
          attempt {review.attemptN} of {p.maxAttempts}
          {review.verdict ? ` · score ${review.verdict.score.toFixed(2)}` : ''}
        </span>
      </div>
      <div style={{ fontSize: 13, color: 'var(--text-primary)', marginBottom: 8 }}>
        {review.reason}
      </div>

      {open.map((c) => (
        <div
          key={c.id}
          data-testid="review-criterion"
          style={{ padding: '8px 0', borderTop: '1px solid var(--border-subtle)' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontFamily: MONO, fontSize: 13, color: 'var(--text-primary)' }}>
              {c.id}
            </span>
            <Chip tone={STATUS_TONE[c.status ?? 'fail'] ?? 'var(--text-secondary)'}>
              {c.status ?? 'fail'}
            </Chip>
          </div>
          <div
            style={{
              fontSize: 12,
              color: 'var(--text-secondary)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {c.evidence}
          </div>
        </div>
      ))}

      {review.evidence.length > 0 && (
        <div
          data-testid="review-evidence"
          style={{ padding: '8px 0', borderTop: '1px solid var(--border-subtle)' }}
        >
          <span style={LABEL}>Evidence</span>
          {review.evidence.map((e) => (
            <div
              key={e.id}
              style={{ fontFamily: MONO, fontSize: 12, color: 'var(--text-tertiary)' }}
            >
              {e.kind} · {e.producer} · {e.bytes} bytes · {e.id}
            </div>
          ))}
        </div>
      )}

      {review.pendingRetry ? (
        <div
          data-testid="review-retry-queued"
          style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '12px 0' }}
        >
          Retry recorded. The next attempt starts when an Ethos host picks it up.
        </div>
      ) : (
        <>
          <input
            data-testid="review-note"
            aria-label="Note for this decision"
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Note (optional). On Retry it leads the next attempt; on Reject it becomes the error."
            style={{
              width: '100%',
              marginTop: 8,
              fontSize: 13,
              padding: '4px 8px',
              background: 'var(--bg-secondary)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-sm)',
            }}
          />
          {noAttemptsLeft && (
            <div
              data-testid="review-no-attempts"
              style={{ fontSize: 12, color: 'var(--warning)', marginTop: 4 }}
            >
              No attempts left: Retry ends the goal as exhausted.
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, padding: '12px 0', flexWrap: 'wrap' }}>
            <Button
              size="small"
              type="primary"
              disabled={p.busy}
              onClick={() => p.onDecide({ kind: 'accept', note })}
            >
              Accept
            </Button>
            <Button
              size="small"
              disabled={p.busy}
              onClick={() => p.onDecide({ kind: 'retry', note })}
            >
              Retry
            </Button>
            {confirmReject ? (
              <>
                <Button
                  size="small"
                  danger
                  type="primary"
                  disabled={p.busy}
                  onClick={() => p.onDecide({ kind: 'reject', note })}
                >
                  Yes, reject goal
                </Button>
                <Button size="small" onClick={() => setConfirmReject(false)}>
                  Keep goal
                </Button>
              </>
            ) : (
              <Button size="small" danger disabled={p.busy} onClick={() => setConfirmReject(true)}>
                Reject
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
