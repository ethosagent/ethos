import type { SecretsResolver, Storage } from '@ethosagent/types';
import {
  createStandaloneMissions,
  type DisposerStack,
  type MissionEnvironmentDeps,
  type MissionsRuntime,
  type StandaloneMissions,
} from '@ethosagent/wiring';
import type { CreateWebApiOptions } from '../index';
import { MissionsService } from '../services/missions.service';

/**
 * The missions web service. The runtime is the loop's (`opts.missions`) when the host passes it;
 * otherwise a standalone one is composed on the first call (`createStandaloneMissions`) and closed
 * with the app. Either way a write takes `missions.write.lock`, so a state change from here and a
 * tick in another process serialise; nothing is composed while a surface only reads an empty ledger.
 */
export function buildMissionsService(
  opts: Pick<CreateWebApiOptions, 'dataDir' | 'personalities' | 'missions'>,
  storage: Storage,
  secrets: SecretsResolver,
  disposers: DisposerStack,
  readConfig: MissionEnvironmentDeps['config'],
): MissionsService {
  let standalone: StandaloneMissions | undefined;
  disposers.push('missions (standalone)', async () => standalone?.dispose());
  const runtime = (): MissionsRuntime => {
    if (opts.missions) return opts.missions;
    standalone ??= createStandaloneMissions({
      storage,
      dataDir: opts.dataDir,
      personalities: opts.personalities,
    });
    return standalone.missions;
  };
  return new MissionsService({
    storage,
    dataDir: opts.dataDir,
    personalities: opts.personalities,
    runtime,
    config: readConfig,
    secrets,
  });
}
