import { parseInitiativeFile } from '@ethosagent/initiative-runner';
import type { Storage } from '@ethosagent/types';
import type { ComposeMissionsDeps } from './compose-missions-types';

/**
 * `cadence.report` default: the linked initiative's `delivery.digest_time` (its file, read through
 * Storage). `undefined` when nothing is linked or the file has no usable time. Split from
 * compose-missions.ts for its size limit.
 */
export async function initiativeDigestTime(
  initiatives: ComposeMissionsDeps['initiatives'],
  storage: Storage,
  missionId: string,
): Promise<string | undefined> {
  if (!(await initiatives.ready())) return undefined;
  for (const initiativeId of initiatives.missionLinks.linkedTo(missionId)) {
    const row = initiatives.store.getInitiative(initiativeId);
    const text = row === null ? null : await storage.read(row.configPath);
    if (text === null) continue;
    const parsed = parseInitiativeFile(text);
    if (parsed.ok && /^\d{1,2}:\d{2}$/.test(parsed.file.delivery.digest_time)) {
      return parsed.file.delivery.digest_time;
    }
  }
  return undefined;
}
