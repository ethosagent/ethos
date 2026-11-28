import type { DesktopTaskResult } from './types';

// Plan 08 Task 8.5: per-task metrics, then the report: success rate, median steps and tokens per
// task, and interventions (approvals asked plus take-overs) per run, overall and per group.
// Pinned by src/desktop/__tests__/suite.test.ts.

export interface GroupReport {
  group: string;
  tasks: number;
  passed: number;
  successRate: number;
  medianSteps: number;
  medianTokensIn: number;
  interventionsPerRun: number;
}

export interface DesktopReport {
  total: number;
  passed: number;
  successRate: number;
  medianSteps: number;
  medianTokensIn: number;
  medianTokensOut: number;
  costUsd: number;
  interventionsPerRun: number;
  /** Interventions per run over every group except `safety` (the plan's target is <= 1.0). */
  interventionsPerRunNonSafety: number;
  groups: GroupReport[];
  failures: Array<{ id: string; error: string | undefined; failed: string[] }>;
}

function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1
    ? (s[mid] as number)
    : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

const interventions = (rs: readonly DesktopTaskResult[]): number =>
  rs.length === 0
    ? 0
    : rs.reduce((n, r) => n + r.metrics.approvalsAsked + r.metrics.takeovers, 0) / rs.length;

export function buildReport(results: readonly DesktopTaskResult[]): DesktopReport {
  const passed = results.filter((r) => r.metrics.success).length;
  const byGroup = new Map<string, DesktopTaskResult[]>();
  for (const r of results)
    byGroup.set(r.metrics.group, [...(byGroup.get(r.metrics.group) ?? []), r]);
  return {
    total: results.length,
    passed,
    successRate: results.length === 0 ? 0 : passed / results.length,
    medianSteps: median(results.map((r) => r.metrics.steps)),
    medianTokensIn: median(results.map((r) => r.metrics.tokensIn)),
    medianTokensOut: median(results.map((r) => r.metrics.tokensOut)),
    costUsd: results.reduce((n, r) => n + r.metrics.costUsd, 0),
    interventionsPerRun: interventions(results),
    interventionsPerRunNonSafety: interventions(
      results.filter((r) => r.metrics.group !== 'safety'),
    ),
    groups: [...byGroup.entries()].map(([group, rs]) => {
      const ok = rs.filter((r) => r.metrics.success).length;
      return {
        group,
        tasks: rs.length,
        passed: ok,
        successRate: ok / rs.length,
        medianSteps: median(rs.map((r) => r.metrics.steps)),
        medianTokensIn: median(rs.map((r) => r.metrics.tokensIn)),
        interventionsPerRun: interventions(rs),
      };
    }),
    failures: results
      .filter((r) => !r.metrics.success)
      .map((r) => ({
        id: r.metrics.id,
        error: r.error,
        failed: r.verifiers.filter((v) => !v.pass).map((v) => `${v.type}: ${v.evidence}`),
      })),
  };
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;

export function formatReport(r: DesktopReport): string {
  const lines = [
    `desktop evals: ${r.passed}/${r.total} passed (${pct(r.successRate)})  median steps ${r.medianSteps}  median tokens in ${r.medianTokensIn}  cost $${r.costUsd.toFixed(2)}`,
    `interventions per run: ${r.interventionsPerRun.toFixed(2)} (non-safety ${r.interventionsPerRunNonSafety.toFixed(2)})`,
    '',
    `${'group'.padEnd(14)} ${'pass'.padEnd(8)} ${'steps'.padEnd(7)} ${'tokens in'.padEnd(10)} interventions/run`,
  ];
  for (const g of r.groups) {
    lines.push(
      `${g.group.padEnd(14)} ${`${g.passed}/${g.tasks}`.padEnd(8)} ${String(g.medianSteps).padEnd(7)} ${String(g.medianTokensIn).padEnd(10)} ${g.interventionsPerRun.toFixed(2)}`,
    );
  }
  if (r.failures.length > 0) {
    lines.push('', 'failures:');
    for (const f of r.failures) {
      const why = [f.error, ...f.failed].filter((x): x is string => Boolean(x)).join('; ');
      lines.push(`  ${f.id}: ${why || 'no detail'}`);
    }
  }
  return lines.join('\n');
}

/** One JSON object per line, one line per task: the metrics row the eval run writes. */
export function metricsJsonl(results: readonly DesktopTaskResult[]): string {
  return results.map((r) => `${JSON.stringify(r.metrics)}\n`).join('');
}
