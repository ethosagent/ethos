import type { Storage } from '@ethosagent/types';
import { type DisposerStack, openExperienceStore } from '@ethosagent/wiring';
import type { CreateWebApiOptions } from '../index';
import { ExperienceService } from '../services/experience.service';

/**
 * The experience flywheel's web service. `learning/experience.db` is opened lazily on the first
 * RPC, so a server that never sees feedback never creates it.
 */
export function buildExperienceService(
  opts: Pick<CreateWebApiOptions, 'dataDir' | 'sessionStore'>,
  storage: Storage,
  disposers: Pick<DisposerStack, 'push'>,
): ExperienceService {
  const service = new ExperienceService({
    sessions: opts.sessionStore,
    openStore: () => openExperienceStore(opts.dataDir, storage),
  });
  disposers.push('experience.db', () => service.close());
  return service;
}
