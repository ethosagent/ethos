import type { VerifierMetricsWire } from '@ethosagent/web-contracts';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { goalsKeys } from '../../features/goals/api/keys';
import { rpc } from '../../rpc';

// Task F2: verification health for the Goals page. The numbers are `VerifierMetrics`
// (extensions/goal-verifier/src/metrics.ts) over the last 30 days, the same fields and wording as
// `ethos goals metrics` (apps/ethos/src/lib/goal-metrics-cli.ts). Read-only; shown whatever the
// verifier mode, because a false "done" (reopen) of a past goal must stay visible (ruling P29).

const WINDOW_DAYS = 30;

const pct = (r: number): string => `${(r * 100).toFixed(1)}%`;
const round = (n: number): string => String(Math.round(n * 10) / 10);

function minutes(m: VerifierMetricsWire['reviewMinutes'], unit: string): string {
  if (m.count === 0 || m.p50 === null || m.p90 === null) return 'none';
  return `p50 ${round(m.p50)}, p90 ${round(m.p90)} (${m.count} ${unit}${m.count === 1 ? '' : 's'})`;
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }): ReactNode {
  return (
    <div style={{ minWidth: 150 }} title={hint}>
      <div
        style={{
          fontSize: 11,
          fontWeight: 500,
          color: 'var(--text-tertiary)',
          textTransform: 'uppercase',
          letterSpacing: '0.08em',
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontSize: 13,
          color: 'var(--text-primary)',
          fontFamily: "'Geist Mono', monospace",
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {value}
      </div>
    </div>
  );
}

export function MetricsStrip({ metrics: m }: { metrics: VerifierMetricsWire }): ReactNode {
  if (m.completed === 0 && m.eligibleGoals === 0) return null;
  const byLevel = Object.entries(m.falseDoneRateByLevel)
    .map(([level, r]) => `${level} ${pct(r)}`)
    .join(', ');
  const levels = Object.entries(m.completedByLevel)
    .filter(([, n]) => n > 0)
    .map(([level, n]) => `${level} ${n}`)
    .join(', ');
  return (
    <section
      aria-label="Verification metrics"
      data-testid="metrics-strip"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: '12px 24px',
        padding: '12px 16px',
        marginBottom: 16,
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-md)',
        background: 'var(--bg-elevated)',
      }}
    >
      <Stat label="Completed" value={`${m.completed}${levels ? ` (${levels})` : ''}`} />
      <Stat
        label="False done"
        value={`${m.falseDone} of ${m.completed} (${pct(m.falseDoneRate)})`}
        hint={byLevel ? `By level: ${byLevel}` : 'Reopened goals over completed goals'}
      />
      {byLevel && <Stat label="By level" value={byLevel} />}
      <Stat
        label="Goals with an executable check"
        value={`${m.goalsWithExecutableCheck} of ${m.eligibleGoals} (${pct(m.executableCheckShare)})`}
        hint="Eligible goals with at least one executable check"
      />
      <Stat label="Review minutes" value={minutes(m.reviewMinutes, 'review')} />
      <Stat label="Approval minutes" value={minutes(m.approvalMinutes, 'approval')} />
      <Stat label="Contested" value={pct(m.contestedRate)} />
      <Stat label="Weak specs" value={pct(m.weakSpecShare)} />
      <Stat label="Test-infra flagged" value={pct(m.testInfraFlagRate)} />
      <Stat label="Lock violations" value={String(m.lockViolations)} />
      <Stat label="Verify spend" value={`$${m.verifySpendUsd.toFixed(2)}`} />
      <div
        style={{ flexBasis: '100%', fontSize: 11, color: 'var(--text-tertiary)' }}
      >{`Last ${WINDOW_DAYS} days`}</div>
    </section>
  );
}

/** The strip with its own data; nothing while loading, and nothing when the server has no metrics. */
export function GoalMetricsStrip(): ReactNode {
  const q = useQuery({
    queryKey: goalsKeys.metrics(WINDOW_DAYS),
    queryFn: () => rpc.goals.metrics({ sinceDays: WINDOW_DAYS }),
    // A 30-day aggregate: a minute of staleness is fine, a refetch on every window focus is not.
    staleTime: 60_000,
    retry: false,
  });
  if (!q.data) return null;
  return <MetricsStrip metrics={q.data} />;
}
