import type { ReactNode } from 'react';

export type VerificationLevel = 'verified' | 'verified_host' | 'human' | 'unverified' | 'legacy';

const LABELS: Record<VerificationLevel, string> = {
  verified: 'verified',
  verified_host: 'verified (host)',
  human: 'human',
  unverified: 'unverified',
  legacy: '—',
};

const TITLES: Record<VerificationLevel, string> = {
  verified: 'Checks were locked and run in a sandbox',
  verified_host: 'Checks were locked and run on the host',
  human: 'A person accepted the result',
  unverified: 'No acceptance criteria: only the implicit goal check judged this result',
  legacy: 'Judged by an acceptance spec written before verification levels',
};

function toneFor(level: VerificationLevel | null): string {
  if (level === 'unverified') return 'var(--warning)';
  if (level === 'verified' || level === 'verified_host' || level === 'human') {
    return 'var(--success)';
  }
  return 'var(--text-tertiary)';
}

/**
 * How a terminal goal was verified. `unverified` is the one that needs the operator's eye
 * (warning tone); `legacy` and a missing level (a goal that is not terminal, or predates the
 * column) are a muted dash.
 */
export function VerificationBadge({
  level,
}: {
  level: VerificationLevel | null | undefined;
}): ReactNode {
  const resolved = level ?? null;
  const tone = toneFor(resolved);
  const muted = resolved === null || resolved === 'legacy';
  return (
    <span
      data-testid="verification-badge"
      title={resolved ? TITLES[resolved] : 'No verification level recorded'}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '2px 8px',
        borderRadius: 'var(--radius-full)',
        fontSize: 11,
        fontWeight: 500,
        color: tone,
        background: muted ? 'transparent' : `color-mix(in srgb, ${tone} 15%, transparent)`,
      }}
    >
      {resolved ? LABELS[resolved] : '—'}
    </span>
  );
}
