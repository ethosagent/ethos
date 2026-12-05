import type { VerifierMetrics } from '@ethosagent/wiring';

// The text of `ethos goals metrics`. The numbers are `VerifierMetrics` as computed by wiring's
// `LoopGoals.metrics` (extensions/goal-verifier/src/metrics.ts); the web strip shows the same fields.

const pct = (r: number): string => `${(r * 100).toFixed(1)}%`;

const round = (n: number): string => String(Math.round(n * 10) / 10);

function minutes(label: string, m: VerifierMetrics['reviewMinutes'], unit: string): string {
  if (m.count === 0 || m.p50 === null || m.p90 === null) return `${label}: none`;
  return `${label}: p50 ${round(m.p50)}, p90 ${round(m.p90)} (${m.count} ${unit}${m.count === 1 ? '' : 's'})`;
}

export function formatMetrics(m: VerifierMetrics): string[] {
  const levels = Object.entries(m.completedByLevel)
    .filter(([, n]) => n > 0)
    .map(([level, n]) => `${level} ${n}`)
    .join(', ');
  const byLevel = Object.entries(m.falseDoneRateByLevel)
    .map(([level, r]) => `${level} ${pct(r)}`)
    .join(', ');
  return [
    `Verification metrics, ${m.window.since.slice(0, 10)} to ${m.window.until.slice(0, 10)}`,
    `Completed: ${m.completed}${levels ? ` (${levels})` : ''}`,
    `False done: ${m.falseDone} of ${m.completed} (${pct(m.falseDoneRate)})${byLevel ? `; by level: ${byLevel}` : ''}`,
    `Goals with an executable check: ${m.goalsWithExecutableCheck} of ${m.eligibleGoals} (${pct(m.executableCheckShare)})`,
    minutes('Review minutes', m.reviewMinutes, 'review'),
    minutes('Approval minutes', m.approvalMinutes, 'approval'),
    `Contested: ${pct(m.contestedRate)}`,
    `Weak specs: ${pct(m.weakSpecShare)}`,
    `Test-infra flagged: ${pct(m.testInfraFlagRate)}`,
    `Lock violations: ${m.lockViolations}`,
    `Verify spend: $${m.verifySpendUsd.toFixed(2)}`,
  ];
}
