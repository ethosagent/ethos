import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import { EthosError } from '@ethosagent/types';
import {
  ALERT_MESSAGE_MAX_CHARS,
  type EvalRegressionEvent,
  publicPreflightRefusal,
  type RunSpec,
  type RunSummary,
  renderAlertMessage,
  renderRunMarkdown,
  runEvalSuite,
} from '@ethosagent/wiring';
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

const SCORE: RunSummary['perSuite'][number] = {
  suiteId: 'engineer',
  split: 'all',
  fingerprintKey: 'fp',
  status: 'valid',
  tasks: 20,
  attempts: 40,
  pass1: 0.7,
  ci95: [0.6, 0.8],
  costMedianUsd: 0,
  costPerPassUsd: null,
  latencyP50Ms: 0,
  latencyP90Ms: 0,
  tokensMedian: 0,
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

type StubDeps = EvalCronDeps & {
  specs: RunSpec[];
  alertReads: string[];
  events: EvalRegressionEvent[];
  errors: string[];
};

function stubDeps(today: Date): StubDeps {
  const specs: RunSpec[] = [];
  const alertReads: string[] = [];
  const events: EvalRegressionEvent[] = [];
  const errors: string[] = [];
  return {
    specs,
    alertReads,
    events,
    errors,
    now: () => today,
    recordRegression: (e) => {
      events.push(e);
    },
    onError: (message) => {
      errors.push(message);
    },
    reportRef: (job) => `/home/.ethos/cron/output/${job}/`,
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
    expect(out.output).toMatch(/skipped/i);
    expect(out.output).toMatch(/weekly/i);
    expect(out.delivery).toBe('');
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
    expect(out.output).toBe(renderRunMarkdown(SUMMARY, [ALERT]));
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
    expect(out.output).toBe(renderRunMarkdown(SUMMARY, [ALERT]));
    expect(out.output).toContain('**HARD** engineer');
  });

  it('keeps the finished run report when reading its alerts throws', async () => {
    const deps = stubDeps(SUNDAY);
    deps.alerts = () => {
      throw new Error('evals.db locked');
    };
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.output).toBe(renderRunMarkdown(SUMMARY, [], 'evals.db locked'));
    expect(out.output).toContain('## Eval run run-7');
    expect(out.output).toContain('alerts unreadable: evals.db locked');
    expect(out.output).not.toContain('No regression alert.');
    expect(out.delivery).toBe(
      'eval-weekly: alerts unreadable (evals.db locked) — see the full report: /home/.ethos/cron/output/eval-weekly/',
    );
    expect(deps.events).toEqual([]);
  });

  it('awaits an async alerts reader, the shared withEvalReader path (final review M4)', async () => {
    const deps = stubDeps(SUNDAY);
    deps.alerts = async () => [ALERT];
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.output).toBe(renderRunMarkdown(SUMMARY, [ALERT]));
    expect(deps.events).toHaveLength(1);
  });

  it('keeps the finished run report when an async alerts read rejects', async () => {
    const deps = stubDeps(SUNDAY);
    deps.alerts = async () => {
      throw new Error('evals.db locked');
    };
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.output).toBe(renderRunMarkdown(SUMMARY, [], 'evals.db locked'));
  });

  // --- F3: channel text (U1–U3) and eval.regression events (U4) ----------

  it('delivers the short alert message, not the report, naming the full report', async () => {
    const deps = stubDeps(SUNDAY);
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.delivery).toBe(
      renderAlertMessage({
        job: 'eval-weekly',
        summary: SUMMARY,
        alerts: [ALERT],
        reportRef: '/home/.ethos/cron/output/eval-weekly/',
      }),
    );
  });

  it('writes one eval.regression event per alert row', async () => {
    const deps = stubDeps(SUNDAY);
    const soft = {
      ...ALERT,
      alertId: 'run-7--reviewer',
      suiteId: 'reviewer',
      severity: 'soft' as const,
      delta: -0.05,
      ciHigh: -0.01,
      changedJson: '{"categories":[],"changed":["model"],"from":{"model":"a"},"to":{"model":"b"}}',
    };
    deps.alerts = () => [ALERT, soft];
    await runScheduledEval('weekly', makeConfig(), deps);
    expect(deps.events).toEqual([
      {
        runId: 'run-7',
        suiteId: 'engineer',
        severity: 'hard',
        delta: -0.15,
        ciUpper: -0.1,
        changed: [],
      },
      {
        runId: 'run-7',
        suiteId: 'reviewer',
        severity: 'soft',
        delta: -0.05,
        ciUpper: -0.01,
        changed: ['model'],
      },
    ]);
  });

  it('a failing event write is logged and does not fail the run', async () => {
    const deps = stubDeps(SUNDAY);
    deps.recordRegression = () => {
      throw new Error('observability.db locked');
    };
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.output).toBe(renderRunMarkdown(SUMMARY, [ALERT]));
    expect(out.delivery).toContain('engineer (hard)');
    expect(deps.errors).toHaveLength(1);
    expect(deps.errors[0]).toMatch(/eval\.regression/);
  });

  it('caps the delivery and bounds an unreadable-alerts reason', async () => {
    const deps = stubDeps(SUNDAY);
    deps.alerts = () => {
      throw new Error('x'.repeat(10_000));
    };
    deps.run = async () => ({ ...SUMMARY, status: 'invalid', infraErrorRate: 0.12 });
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.delivery.length).toBeLessThanOrEqual(ALERT_MESSAGE_MAX_CHARS);
    expect(out.delivery).toContain('eval-weekly invalid: infra errors 12.0%');
    expect(out.delivery).toContain('see the full report: /home/.ethos/cron/output/eval-weekly/');
  });

  it('caps an alert message joined with a long notice', async () => {
    const deps = stubDeps(SUNDAY);
    const suites = Array.from({ length: 300 }, (_, i) => ({
      ...SCORE,
      suiteId: `suite-with-a-long-name-${i}`,
      status: 'invalid' as const,
    }));
    deps.run = async () => ({ ...SUMMARY, status: 'invalid', perSuite: suites });
    deps.alerts = () => Array.from({ length: 300 }, (_, i) => ({ ...ALERT, suiteId: `s-${i}` }));
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.delivery.length).toBeLessThanOrEqual(ALERT_MESSAGE_MAX_CHARS);
  });

  it('a clean run delivers nothing unless alert.onClean is true', async () => {
    const clean = stubDeps(MONDAY);
    clean.alerts = () => [];
    expect((await runScheduledEval('weekly', makeConfig(), clean)).delivery).toBe('');

    const onClean = stubDeps(MONDAY);
    onClean.alerts = () => [];
    const out = await runScheduledEval(
      'weekly',
      makeConfig({ evalSuite: { alert: { onClean: true } } }),
      onClean,
    );
    expect(out.delivery).toBe('eval-weekly clean (run run-7): no regression');
  });

  it('an invalid run delivers the one-line notice even with onClean false', async () => {
    const deps = stubDeps(MONDAY);
    deps.alerts = () => [];
    deps.run = async () => ({ ...SUMMARY, status: 'invalid', infraErrorRate: 0.12 });
    const out = await runScheduledEval('weekly', makeConfig(), deps);
    expect(out.delivery).toBe('eval-weekly invalid: infra errors 12.0% — check Docker');
  });
});

// The monthly public SWE-bench run (plan 02b D11): no alert is ever read,
// recorded or delivered. The channel gets an invalid-run notice, a refused
// pre-flight, or (with `alert.onClean`) the clean summary, and nothing else.
describe('runScheduledEval — monthly (plan 02b D11)', () => {
  const JOB = 'eval-public-swebench-verified';

  it('runs publicMonthlySpec and never reads, records or delivers an alert', async () => {
    const deps = stubDeps(MONDAY); // `alerts` would return ALERT if it were read
    const out = await runScheduledEval('monthly', makeConfig(), deps);
    expect(deps.specs).toHaveLength(1);
    expect(deps.specs[0]).toMatchObject({
      suites: ['swebench-verified'],
      trigger: 'monthly',
      attempts: 1,
      sample: { perPersonality: 50, seed: 'swebench-verified-monthly-v1' },
    });
    expect(deps.alertReads).toEqual([]);
    expect(deps.events).toEqual([]);
    expect(out.output).toBe(renderRunMarkdown(SUMMARY, []));
    expect(out.delivery).toBe('');
  });

  it('runs on the Sunday the weekly run owns: only the nightly yields', async () => {
    const deps = stubDeps(SUNDAY);
    await runScheduledEval(
      'monthly',
      makeConfig({ evalSuite: { weekly: { enabled: true } } }),
      deps,
    );
    expect(deps.specs.map((x) => x.trigger)).toEqual(['monthly']);
  });

  it('an invalid run delivers the notice, named for the monthly job', async () => {
    const deps = stubDeps(MONDAY);
    deps.run = async () => ({ ...SUMMARY, status: 'invalid', infraErrorRate: 0.12 });
    const out = await runScheduledEval('monthly', makeConfig(), deps);
    expect(out.delivery).toBe(`${JOB} invalid: infra errors 12.0% — check Docker`);
    expect(deps.alertReads).toEqual([]);
  });

  it('a clean run delivers a scored (not clean) summary only with alert.onClean', async () => {
    const off = await runScheduledEval('monthly', makeConfig(), stubDeps(MONDAY));
    expect(off.delivery).toBe('');
    const on = await runScheduledEval(
      'monthly',
      makeConfig({ evalSuite: { alert: { onClean: true } } }),
      stubDeps(MONDAY),
    );
    // Never "no regression": a monthly run is not compared to anything (rule 12).
    expect(on.delivery).toBe(`${JOB} scored (run run-7): not compared, monthly runs never alert`);
    expect(on.delivery).not.toMatch(/no regression/);
  });

  // A refused pre-flight (allowDockerSocket false, Linux, a placeholder harness
  // image) is an INVALID_INPUT from `runEvalSuite`. A thrown error would only
  // reach the cron tick's log and `lastError`; the monthly job turns it into a
  // delivered notice and a persisted report, so the operator is told.
  it('a refused pre-flight becomes a delivered notice, not a thrown error', async () => {
    const deps = stubDeps(MONDAY);
    deps.run = async () => {
      throw publicPreflightRefusal(
        'SWE-bench grading mounts the Docker socket',
        'Set evalSuite.public.swebenchVerified.allowDockerSocket: true in config.yaml.',
      );
    };
    const out = await runScheduledEval('monthly', makeConfig(), deps);
    expect(out.delivery).toBe(
      `${JOB} refused: SWE-bench grading mounts the Docker socket. ` +
        'Set evalSuite.public.swebenchVerified.allowDockerSocket: true in config.yaml.',
    );
    expect(out.output).toContain(out.delivery);
    expect(deps.alertReads).toEqual([]);
  });

  // The real `runEvalSuite` over an empty data dir: the suite was never imported.
  it('a monthly run of a never-imported suite delivers the refused notice', async () => {
    const home = mkdtempSync(join(tmpdir(), 'eval-cron-'));
    try {
      const deps = stubDeps(MONDAY);
      deps.run = (spec) => runEvalSuite(makeConfig(), spec, { dataDir: home });
      const out = await runScheduledEval('monthly', makeConfig(), deps);
      expect(out.delivery).toContain(`${JOB} refused: suite swebench-verified is not imported.`);
      expect(out.delivery).toContain('ethos eval import swebench-verified');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('an INVALID_INPUT that is not a pre-flight refusal throws for the cron tick to log', async () => {
    const deps = stubDeps(MONDAY);
    deps.run = async () => {
      throw new EthosError({ code: 'INVALID_INPUT', cause: 'bad spec', action: 'fix it' });
    };
    await expect(runScheduledEval('monthly', makeConfig(), deps)).rejects.toThrow('bad spec');
  });

  it('any other failure of the monthly run still throws for the cron tick to log', async () => {
    const deps = stubDeps(MONDAY);
    deps.run = async () => {
      throw new Error('disk full');
    };
    await expect(runScheduledEval('monthly', makeConfig(), deps)).rejects.toThrow('disk full');
  });

  it('a nightly refusal is unchanged: it throws', async () => {
    const deps = stubDeps(MONDAY);
    deps.run = async () => {
      throw new EthosError({ code: 'INVALID_INPUT', cause: 'x', action: 'y' });
    };
    await expect(runScheduledEval('nightly', makeConfig(), deps)).rejects.toThrow();
  });
});
