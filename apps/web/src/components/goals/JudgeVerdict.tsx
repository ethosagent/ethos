import type { GoalAttemptWire } from '@ethosagent/web-contracts';
import type { ReactNode } from 'react';

/** The score and per-criterion lines of an attempt's verdict (the right-hand box of a finished goal). */
export function JudgeVerdict({
  verdict,
  onSelectCriterion,
}: {
  verdict: NonNullable<GoalAttemptWire['verdict']>;
  /** Given when the evidence page is on screen: each line then links to its criterion's evidence. */
  onSelectCriterion?(criterionId: string): void;
}): ReactNode {
  return (
    <div style={{ width: 220, flexShrink: 0 }}>
      <div
        style={{
          padding: '12px 14px',
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border-subtle)',
          background: 'var(--bg-elevated)',
        }}
      >
        <div
          style={{
            fontSize: 10,
            fontWeight: 500,
            color: 'var(--text-tertiary)',
            textTransform: 'uppercase' as const,
            letterSpacing: '0.08em',
            marginBottom: 8,
          }}
        >
          Judge Verdict
        </div>
        <div
          style={{
            fontSize: 20,
            fontWeight: 600,
            color: verdict.score >= 0.8 ? 'var(--success)' : 'var(--warning)',
            marginBottom: 10,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {Math.round(verdict.score * 100)}%
        </div>
        {verdict.perCriterion.map((c) => {
          const ok = c.pass || (c.score != null && c.score >= 0.8);
          return (
            <div
              key={c.id}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 6,
                marginBottom: 6,
                fontSize: 12,
                lineHeight: 1.4,
              }}
            >
              <span
                style={{
                  color: ok ? 'var(--success)' : 'var(--error)',
                  flexShrink: 0,
                  marginTop: 1,
                }}
              >
                {ok ? '✓' : '✗'}
              </span>
              {onSelectCriterion ? (
                <button
                  type="button"
                  data-testid={`verdict-link-${c.id}`}
                  onClick={() => onSelectCriterion(c.id)}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    textAlign: 'left',
                    font: 'inherit',
                    color: 'var(--text-secondary)',
                    textDecoration: 'underline',
                  }}
                >
                  {c.evidence}
                </button>
              ) : (
                <span style={{ color: 'var(--text-secondary)' }}>{c.evidence}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
