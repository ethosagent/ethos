import { useEffect, useRef, useState } from 'react';
import { useRuntimeHealth } from '../../features/settings/api/execution';

// The runtime-health strip (plan actionable-failures §4.9, D8). It sits above the composer and says
// what the next docker turn would trip on (an unpulled image, a stopped daemon) with the exact
// command that fixes it. It SHOWS and COPIES: there is no Fix button. Applying a fix is the agent's
// `apply_remedy` tool behind the approval modal, so there is one path and one audit trail.
//
// A strip, not a Card (DESIGN.md "Cards earn existence"): one row per failing check, a glyph AND
// words (never colour alone), the command in Geist Mono. Hidden while loading, when every check is
// ok, and when the probe itself fails: a broken health call must not become a second error banner.

const COPIED_MS = 2_000;

type CopyState = 'idle' | 'copied' | 'failed';

export interface RuntimeHealthStripProps {
  personalityId: string;
}

export function RuntimeHealthStrip({ personalityId }: RuntimeHealthStripProps) {
  const health = useRuntimeHealth(personalityId);
  const checks = health.data?.checks ?? [];
  if (checks.length === 0) return null;
  return (
    <div className="runtime-health" role="status" aria-label="Runtime health">
      {checks.map((c) => (
        <HealthRow
          key={`${c.id}:${c.remedy?.id ?? ''}`}
          status={c.status}
          message={c.message}
          fix={c.remedy?.command ?? c.remedy?.summary}
          copyable={c.remedy?.command !== undefined}
        />
      ))}
    </div>
  );
}

function HealthRow({
  status,
  message,
  fix,
  copyable,
}: {
  status: 'warn' | 'error';
  message: string;
  fix: string | undefined;
  copyable: boolean;
}) {
  const [copy, setCopy] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const doCopy = () => {
    if (!fix) return;
    const done = (state: CopyState) => {
      setCopy(state);
      clearTimeout(timer.current);
      // A failure stays: the person needs the hint until they have selected the command.
      if (state === 'copied') timer.current = setTimeout(() => setCopy('idle'), COPIED_MS);
    };
    if (!navigator.clipboard) return done('failed');
    navigator.clipboard.writeText(fix).then(
      () => done('copied'),
      () => done('failed'),
    );
  };

  return (
    <div className={`runtime-health-row is-${status}`} data-testid="runtime-health-row">
      <span className="runtime-health-glyph" aria-hidden="true">
        {status === 'error' ? '✗' : '⚠'}
      </span>
      <span className="runtime-health-sr">{status === 'error' ? 'Error: ' : 'Warning: '}</span>
      <div className="runtime-health-body">
        <div className="runtime-health-message">{message}</div>
        {fix ? <code className="runtime-health-fix">{fix}</code> : null}
      </div>
      {copyable ? (
        <button
          type="button"
          className="runtime-health-copy"
          aria-label={`Copy command: ${fix}`}
          onClick={doCopy}
        >
          {copy === 'copied'
            ? 'Copied'
            : copy === 'failed'
              ? 'Copy failed — select the command'
              : 'Copy'}
        </button>
      ) : null}
    </div>
  );
}
