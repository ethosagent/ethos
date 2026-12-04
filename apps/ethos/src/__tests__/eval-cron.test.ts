import type { EthosConfig } from '@ethosagent/config';
import { type RunSpec, type RunSummary, renderRunMarkdown } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { type EvalCronDeps, runScheduledEval } from '../lib/eval-cron';

// The `eval-nightly` / `eval-weekly` system task bodies (plan 02 F2). The
// handlers in `buildSystemTaskHandlers` bind the real `runEvalSuite` and the
// eval store; here both are stubs, so nothing touches Docker or evals.db.

const SUNDAY = new Date(2026, 11, 6, 2, 0, 0);
const MONDAY = new Date(2026, 11, 7, 2, 0, 0);

function makeConfig(over: Partial<EthosConfig> = {}): EthosConfig {
  return { provider: 'anthropic', model: 'm', apiKey: 'sk', personality: 'researcher', ...over };
}

const SUMMARY: RunSummary = {
  runId: 'run-7',
  status: 'completed',
  fingerprintKey: 'k',
  perSuite: [],
  spentUsd: 0.5,
  infraErrorRate: 0,
};

const ALERT = {
  alertId: 'run-7--engineer',
  runId: 'run-7',
  baselineRunId: 'run-1',
  suiteId: 'engineer',
  severity: 'hard' as const,
  delta: -0.15,
  ciLow: -0.2,
  ciHigh: -0.1,
  changedJson: '{"categories":[],"changed":[],"from":{},"to":{}}',
  createdAt: 1,
};

function stubDeps(today: Date): EvalCronDeps & { specs: RunSpec[]; alertReads: string[] } {
  const specs: RunSpec[] = [];
  const alertReads: string[] = [];
  return {
    specs,
    alertReads,
    now: () => today,
    run: async (spec) => {
      specs.push(spec);
      return SUMMARY;
    },
    alerts: (runId) => {
      alertReads.push(runId);
      return [ALERT];
    },
  };
}

describe('runScheduledEval', () => {
  it('nightly no-ops on the weekly day when the weekly run is enabled', async () => {
    const deps = stubDeps(SUNDAY);
    const config = makeConfig({
      evalSuite: { nightly: { enabled: true }, weekly: { enabled: true } },
    });
    const out = await runScheduledEval('nightly', config, deps);
    expect(deps.specs).toEqual([]);
    expect(out).toMatch(/skipped/i);
    expect(out).toMatch(/weekly/i);
  });

  it('nightly runs on the weekly day when the weekly run is disabled', async () => {
    const deps = stubDeps(SUNDAY);
    const out = await runScheduledEval(
      'nightly',
      makeConfig({ evalSuite: { nightly: { enabled: true } } }),
      deps,
    );
    expect(deps.specs).toHaveLength(1);
    expect(deps.specs[0]?.trigger).toBe('nightly');
    expect(deps.specs[0]?.sample?.perPersonality).toBe(40);
    expect(out).toBe(renderRunMarkdown(SUMMARY, [ALERT]));
  });

  it('nightly runs on other days even with weekly enabled', async () => {
    const deps = stubDeps(MONDAY);
    await runScheduledEval(
      'nightly',
      makeConfig({ evalSuite: { weekly: { enabled: true } } }),
      deps,
    );
    expect(deps.specs.map((s) => s.trigger)).toEqual(['nightly']);
  });

  it('weekly runs the full weekly spec and writes the markdown report with its alerts', async () => {
    const deps = stubDeps(SUNDAY);
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(deps.specs).toEqual([
      {
        suites: ['engineer', 'researcher', 'reviewer'],
        split: 'all',
        attempts: 2,
        budgetUsd: 40,
        concurrency: 16,
        trigger: 'weekly',
      },
    ]);
    expect(deps.alertReads).toEqual(['run-7']);
    expect(out).toBe(renderRunMarkdown(SUMMARY, [ALERT]));
    expect(out).toContain('**HARD** engineer');
  });

  it('keeps the finished run report when reading its alerts throws', async () => {
    const deps = stubDeps(SUNDAY);
    deps.alerts = () => {
      throw new Error('evals.db locked');
    };
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out).toBe(renderRunMarkdown(SUMMARY, [], 'evals.db locked'));
    expect(out).toContain('## Eval run run-7');
    expect(out).toContain('alerts unreadable: evals.db locked');
    expect(out).not.toContain('No regression alert.');
  });
});
