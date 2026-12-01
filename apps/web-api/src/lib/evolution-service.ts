import { join } from 'node:path';
import { parseConfigYaml, resolveEvolution } from '@ethosagent/config';
import type { Storage } from '@ethosagent/types';
import type { CreateWebApiOptions } from '../index';
import { EvolutionService } from '../services/evolution.service';
import type { LearningService } from '../services/learning.service';

/**
 * The harness-evolution web service. Settings are read from config.yaml per call, so a Settings
 * save shows without a restart. `opts.evolutionHarness` is how a host composes a `Harness`
 * (`ethos serve` passes it; the desktop app does not yet, so its `evolution.*` calls refuse
 * `unavailable`).
 */
export function buildEvolutionService(
  opts: Pick<CreateWebApiOptions, 'dataDir' | 'personalities' | 'evolutionHarness'>,
  storage: Storage,
  learning: LearningService,
): EvolutionService {
  return new EvolutionService({
    personalities: opts.personalities,
    readSettings: async () => {
      const src = await storage.read(join(opts.dataDir, 'config.yaml'));
      return resolveEvolution(src === null ? {} : parseConfigYaml(src));
    },
    ...(opts.evolutionHarness ? { harness: opts.evolutionHarness } : {}),
    learning: { approve: (i) => learning.approve(i) },
  });
}
