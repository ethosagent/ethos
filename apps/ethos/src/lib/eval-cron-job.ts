import { join } from 'node:path';
import { type EthosConfig, ethosCronDir, ethosDir } from '@ethosagent/config';
import type { SystemTaskHandler } from '@ethosagent/cron';
import { logger } from '../logger';
import { getEthosObservability, getStorage, wiringConfigFor } from '../wiring';

/**
 * The scheduled eval system tasks (plan 02 F2, F3; plan 02b D11). The output is
 * the run's markdown report, persisted to `cron/output/eval-*\/<ts>.md`;
 * `delivery` is the short channel text sent to `evalSuite.alert.origin` (R23).
 * Under `ethos serve` there is no delivery: serve runs no channel adapters and
 * its scheduler gets no `deliver`, so the output file is all there is
 * (docs/content/using/reference/config-yaml/eval-suite.md). The fingerprint
 * carries this build's version (`buildVersionInfo`); `gitSha` stays unset.
 */
export function evalSystemTaskHandlers(config: EthosConfig): Record<string, SystemTaskHandler> {
  return {
    'eval-nightly': () => runScheduledEvalJob('nightly', config),
    'eval-weekly': () => runScheduledEvalJob('weekly', config),
    'eval-public-swebench-verified': () => runScheduledEvalJob('monthly', config),
  };
}

/** `runScheduledEval` bound to the real runner and eval store. */
export async function runScheduledEvalJob(
  kind: 'nightly' | 'weekly' | 'monthly',
  config: EthosConfig,
): Promise<import('./eval-cron').ScheduledEvalResult> {
  const [
    { runScheduledEval },
    { openEvalReader, runEvalSuite, withEvalReader },
    { buildVersionInfo },
  ] = await Promise.all([
    import('./eval-cron'),
    import('@ethosagent/wiring'),
    import('../version-info'),
  ]);
  return runScheduledEval(kind, config, {
    // Resolved inside the run, so a nightly that skips (R22) never reads secrets.
    run: async (spec) =>
      runEvalSuite(await wiringConfigFor(config), spec, {
        ethosVersion: buildVersionInfo().version,
      }),
    // The one eval-store opener the CLI and web RPCs borrow (final review M4).
    alerts: (runId) =>
      withEvalReader(
        () => openEvalReader(ethosDir(), getStorage()),
        (reader) => reader.alerts(runId),
        () => [],
      ),
    // D16 (2), after `runEvalSuite` returned. Fail-open: `runScheduledEval`
    // catches a throw and logs it through `onError`.
    recordRegression: (event) => getEthosObservability().recordEvalRegression(event),
    onError: (message, err) =>
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, `[eval] ${message}`),
    reportRef: (job) => join(ethosCronDir(), 'output', job),
    now: () => new Date(),
  });
}
