import { type EthosConfig, ethosDir } from '@ethosagent/config';
import { ConsoleLogger } from '@ethosagent/logger';
import { EthosError } from '@ethosagent/types';
import { createHarness, createVariantInbox, type Harness } from '@ethosagent/wiring';
import { closeProcessPluginHostPool } from '../plugin-host-pool';
import { getStorage, wiringConfigFor } from '../wiring';

type Args = {
  settings: Parameters<typeof createHarness>[0]['settings'];
  personalityKind: Parameters<typeof createHarness>[0]['personalityKind'];
};

/** At most one reconcile of the archive from the inbox per this many ms, per process (the CLI reconciles every command). */
export const WEB_RECONCILE_MIN_INTERVAL_MS = 2000;

let current: { key: string; harness: Harness; kind: { fn: Args['personalityKind'] } } | null = null;

/** Closes the long-lived harness (archive handle). Run on `ethos serve` shutdown; safe to call twice. */
export async function closeEvolutionHarness(): Promise<void> {
  current?.harness.close();
  current = null;
}

/** The shutdown step `ethos serve` runs for both process-wide handles (one entry keeps serve.ts within its size baseline). */
export async function closePluginHostsAndEvolution(): Promise<void> {
  await closeProcessPluginHostPool();
  await closeEvolutionHarness();
}

/**
 * `createWebApi({ evolutionHarness })` for `ethos serve` (plan 05 Task F2). ONE long-lived harness
 * (archive connection + blob store) per `evolution.*` settings snapshot, closed by
 * `closeEvolutionHarness` on shutdown. The web service calls `close()` after every request, so the
 * returned handle's `close` is a no-op; it never runs a climb (no LLM), only reads, `send` and
 * `restore`, which submit to the learning inbox. Reconcile is throttled to once per
 * `WEB_RECONCILE_MIN_INTERVAL_MS`.
 */
export function evolutionHarnessFor(config: EthosConfig): (args: Args) => Promise<Harness> {
  return async ({ settings, personalityKind }) => {
    const key = JSON.stringify(settings);
    if (current?.key !== key) {
      current?.harness.close();
      const dataDir = ethosDir();
      const storage = getStorage();
      const kind = { fn: personalityKind };
      current = {
        key,
        kind,
        harness: createHarness({
          settings,
          wiringConfig: await wiringConfigFor(config),
          storage,
          dataDir,
          workingDir: process.cwd(),
          log: new ConsoleLogger(),
          personalityKind: (id) => kind.fn(id),
          inbox: createVariantInbox({ storage, dataDir }),
          reconcileThrottle: { minIntervalMs: WEB_RECONCILE_MIN_INTERVAL_MS },
          createLLM: async () => {
            throw new EthosError({
              code: 'NOT_CONFIGURED',
              cause: 'The web UI does not run harness searches.',
              action: 'Run `ethos harness run <personality> --tasks ... --expected ...`.',
              details: { refusal: 'unavailable' },
            });
          },
        }),
      };
    }
    current.kind.fn = personalityKind;
    return { ...current.harness, close() {} };
  };
}
