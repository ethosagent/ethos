import { join } from 'node:path';
import { type EthosConfig, ethosCronDir, ethosDir } from '@ethosagent/config';
import { logger } from '../logger';
import { getEthosObservability, getStorage, wiringConfigFor } from '../wiring';

/** `runScheduledEval` bound to the real runner and eval store. */
export async function runScheduledEvalJob(
  kind: 'nightly' | 'weekly',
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
