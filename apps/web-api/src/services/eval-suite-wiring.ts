import { readConfig } from '@ethosagent/config';
import { ConsoleLogger } from '@ethosagent/logger';
import type { SecretsResolver, Storage } from '@ethosagent/types';
import { evalDockerAvailable, importPublicSuite, runEvalSuite } from '@ethosagent/wiring';
import { EvalSuiteService } from './eval-suite.service';

/**
 * The `evalSuite.*` service as the web composition root builds it: `evalSuite.start` (T9b) loads
 * the CLI's config (secrets resolved) and runs wiring's runner. `ethosVersion` is recorded in the
 * fingerprint of a web-started run as `ethos eval suite run` records it (D13); absent → `dev`.
 */
export function createEvalSuiteService(input: {
  dataDir: string;
  storage: Storage;
  secrets: SecretsResolver;
  ethosVersion?: string | undefined;
}): EvalSuiteService {
  const logger = new ConsoleLogger({ component: 'eval-suite' });
  return new EvalSuiteService({
    dataDir: input.dataDir,
    storage: input.storage,
    run: {
      loadConfig: () => readConfig(input.storage, input.secrets, { dir: input.dataDir }),
      runEvalSuite: (config, spec, deps) => runEvalSuite(config, spec, deps),
      importPublicSuite: (config, suiteId, options) => importPublicSuite(config, suiteId, options),
      dockerAvailable: evalDockerAvailable,
      ethosVersion: input.ethosVersion ?? 'dev',
      onError: (err) =>
        logger.error(`eval run: ${err instanceof Error ? err.message : String(err)}`),
    },
  });
}
