// The two plugin trust lists through config.get / config.update (plan 08 FIX A, FIX B):
// `execution.sandbox.trustedPlugins` and `execution.trustedExecutionPlugins`. One read (the
// parser's `parseTrustedPluginIds`, so the form never shows an entry the gate ignores), one write
// (the whole list; null or empty removes the key) and one check (`pluginIdError`, the words
// config.yaml and web-contracts use). Pinned by `__tests__/services/config-plugin-trust.service.test.ts`.

import { parseTrustedPluginIds } from '@ethosagent/config';
import { pluginIdError } from '@ethosagent/types';

export type TrustListKey = 'execution.sandbox.trustedPlugins' | 'execution.trustedExecutionPlugins';

export function readTrustList(p: Record<string, string>, key: TrustListKey): string[] {
  const raw = p[key];
  return raw === undefined ? [] : parseTrustedPluginIds(key, raw, []);
}

export function setTrustList(
  setList: (key: string, v: string[] | null | undefined, sep?: string) => void,
  key: TrustListKey,
  ids: string[] | null | undefined,
): void {
  setList(key, ids);
}

/** Calls `refuse(key, detail)` for each entry that is not a canonical plugin id. */
export function checkTrustList(
  key: TrustListKey,
  ids: readonly string[] | null | undefined,
  refuse: (key: string, detail: string) => void,
): void {
  for (const id of ids ?? []) {
    const why = pluginIdError(id);
    if (why) refuse(key, `entry '${id}' ${why}`);
  }
}
