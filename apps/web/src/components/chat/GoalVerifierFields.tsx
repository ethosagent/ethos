import type { ReactNode } from 'react';
import { MONO } from '../../features/goals/lib/mono';

// The create form's verifier fields (verifier-first goals). Shown only when the server reports a
// verifier mode (`goals.settings` -> `verifierMode`): "Skip verification" under `optional`, and the
// JSON checks field under `optional` and `required`. The server validates both (`checkCreatorSpec`);
// this component only collects them. Pinned by __tests__/goal-verifier-fields.test.ts.

export interface GoalVerifierFieldsProps {
  mode: 'off' | 'optional' | 'required';
  skipVerify: boolean;
  onSkipVerify(v: boolean): void;
  specJson: string;
  onSpecJson(v: string): void;
  error: string | null;
}

const HELP = {
  fontSize: 11,
  color: 'var(--text-tertiary)',
  marginTop: 6,
  lineHeight: 1.4,
} as const;

export function GoalVerifierFields(p: GoalVerifierFieldsProps): ReactNode {
  if (p.mode === 'off') return null;
  return (
    <div data-testid="goal-verifier-fields" style={{ marginBottom: 16 }}>
      {p.mode === 'optional' && (
        <div style={{ marginBottom: 12 }}>
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              cursor: 'pointer',
              fontSize: 13,
              color: 'var(--text-primary)',
            }}
          >
            <input
              type="checkbox"
              checked={p.skipVerify}
              onChange={(e) => p.onSkipVerify(e.target.checked)}
              style={{ cursor: 'pointer' }}
            />
            Skip verification
          </label>
          <div style={HELP}>This goal completes unverified: no checks are drafted or run.</div>
        </div>
      )}
      <label
        htmlFor="goal-verifier-spec"
        style={{ display: 'block', fontSize: 13, color: 'var(--text-primary)', marginBottom: 6 }}
      >
        Verifier checks (JSON, optional)
      </label>
      <textarea
        id="goal-verifier-spec"
        value={p.specJson}
        onChange={(e) => p.onSpecJson(e.target.value)}
        spellCheck={false}
        rows={8}
        style={{
          width: '100%',
          fontFamily: MONO,
          fontSize: 12,
          background: 'var(--bg-secondary)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-sm)',
          padding: 8,
        }}
      />
      {p.error && (
        <div
          data-testid="goal-verifier-error"
          role="alert"
          aria-live="polite"
          style={{ color: 'var(--error)', fontSize: 12 }}
        >
          {p.error}
        </div>
      )}
      <div style={HELP}>
        Checks you write here are approved by you at creation (T0/T1). A T2 spec (secrets, SQL,
        private network, timeout &gt; 300 s) still waits for an operator.
      </div>
    </div>
  );
}
