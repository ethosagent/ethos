import type { MissionVersion } from '@ethosagent/types';

/** The lowest-ordinal version that is neither achieved nor parked: the one being worked, if any. */
export function currentVersion(versions: readonly MissionVersion[]): MissionVersion | undefined {
  return [...versions]
    .sort((a, b) => a.ordinal - b.ordinal)
    .find((v) => v.state !== 'achieved' && v.state !== 'parked');
}
