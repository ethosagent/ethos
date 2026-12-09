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
  let building: Promise<StandaloneMissions> | undefined;
  const runtime = async (): Promise<MissionsRuntime> => {
    if (opts.missions) return opts.missions;
    // The config at the first call feeds the posture and the coding-agent check (F5); one build, even for racing first calls.
    building ??= readConfig().then((config) => {
      standalone = createStandaloneMissions({
        storage,
        dataDir: opts.dataDir,
        personalities: opts.personalities,
        config,
        // The git_push / git_merge undo and redo ports, as the CLI composes them (audit finding 8).
        hostGit: { stateDir: opts.dataDir },
      });
      return standalone;
    });
    return (await building).missions;
  };
  return new MissionsService({
    storage,
    dataDir: opts.dataDir,
    personalities: opts.personalities,
    runtime,
    config: readConfig,
    secrets,
    // The loop host's runtime (`opts.missions`) is built by `composeLoopMissions`, which always
    // composes the planning turn. A standalone runtime has no loop and its ticks run elsewhere: unknown.
    thinkPortsComposed: async () => (opts.missions !== undefined ? true : null),
  });
}
