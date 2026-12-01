import { type EthosConfig, ethosDir } from '@ethosagent/config';
import { ConsoleLogger } from '@ethosagent/logger';
import { EthosError } from '@ethosagent/types';
import { createHarness, createVariantInbox, type Harness } from '@ethosagent/wiring';
import { getStorage, wiringConfigFor } from '../wiring';

/**
 * `createWebApi({ evolutionHarness })` for `ethos serve` (plan 05 Task F2). One harness per `evolution.*`
 * call, built for the settings the web service just read; it never runs a climb (no LLM), only
 * reads, `send` and `restore`, which submit to the learning inbox.
 */
export function evolutionHarnessFor(
  config: EthosConfig,
): (args: {
  settings: Parameters<typeof createHarness>[0]['settings'];
  personalityKind: Parameters<typeof createHarness>[0]['personalityKind'];
}) => Promise<Harness> {
  return async ({ settings, personalityKind }) => {
    const dataDir = ethosDir();
    const storage = getStorage();
    return createHarness({
      settings,
      wiringConfig: await wiringConfigFor(config),
      storage,
      dataDir,
      workingDir: process.cwd(),
      log: new ConsoleLogger(),
      personalityKind,
      inbox: createVariantInbox({ storage, dataDir }),
      createLLM: async () => {
        throw new EthosError({
          code: 'NOT_CONFIGURED',
          cause: 'The web UI does not run harness searches.',
          action: 'Run `ethos harness run <personality> --tasks ... --expected ...`.',
        });
      },
    });
  };
}
