import { join } from 'node:path';
import { parseConfigYaml } from '@ethosagent/config';
import type { Storage } from '@ethosagent/types';
import { privateChatSetFrom } from '@ethosagent/wiring';

/** Per-call readers of `<dataDir>/config.yaml`, so a saved change is seen without a restart. */
export function buildConfigReaders(dataDir: string, storage: Storage) {
  const readConfigYaml = async () => {
    const src = await storage.read(join(dataDir, 'config.yaml'));
    return src === null ? null : parseConfigYaml(src);
  };
  // `gateway.private_chats` as it stands on disk, read per call: a cron job's
  // audience stamp at create, and which sessions an Expression draft may quote.
  const readPrivateChats = async () => {
    const config = await readConfigYaml();
    return config === null ? undefined : privateChatSetFrom(config.gateway?.privateChats);
  };
  return { readConfigYaml, readPrivateChats };
}
