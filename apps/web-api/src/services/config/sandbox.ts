import { buildSandbox, isSandboxConfigKey, resolveSandbox } from '@ethosagent/config';
import type { ConfigGetResult } from './get-result';
import type { ConfigUpdateInput } from './update-input';

// `execution.remote` and `execution.sandbox.*` read and write sides of ConfigService
// (plan 08-sandbox-providers Task 0.10), kept out of `config.service.ts` for the source-size gate.

const PREFIX = 'execution.';

/**
 * What `config.get` reports for the sandbox keys. The values come from the SAME parser the
 * gateway boots with (`buildSandbox` over the keys it claims), so a hand-edited out-of-range
 * number reads back clamped, exactly as the runtime will use it, and a key the parser would
 * refuse never shows. Keys with a default are resolved; the rest are null when unset.
 * `envPreviews` holds a redacted preview per variable: the vault value is never returned.
 */
export async function readExecutionSandbox(
  p: Record<string, string>,
  keyPreview: (value: string | undefined) => Promise<string | null>,
): Promise<ConfigGetResult['executionSandbox']> {
  const kv: Record<string, string> = {};
  for (const [key, value] of Object.entries(p)) {
    if (isSandboxConfigKey(key)) kv[key.slice(PREFIX.length)] = value;
  }
  const { sandbox } = buildSandbox(kv);
  const r = resolveSandbox(sandbox);
  const envPreviews: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(r.env)) envPreviews[name] = await keyPreview(value);
  return {
    remote: r.remote,
    provider: r.provider ?? null,
    for: r.for,
    idleMinutes: r.idleMinutes,
    backstopExtraMinutes: r.backstopExtraMinutes,
    retainHours: r.retainHours,
    snapshotTtlHours: sandbox?.snapshotTtlHours ?? null,
    maxCostUsd: r.maxCostUsd ?? null,
    egressAllow: r.egressAllow ?? [],
    region: r.region ?? null,
    template: r.template ?? null,
    cpu: r.cpu,
    memoryMb: r.memoryMb,
    envPreviews,
  };
}

/**
 * Per-field merge of an `executionSandbox` patch into the passthrough writes (null clears one
 * key). `egressAllow` replaces the whole list. An `env` value is write-only: non-empty is
 * written (and vaulted by `ConfigRepository` under `execution/sandbox/env/<NAME>`), an empty
 * string keeps the stored reference, null removes the variable. Bounds and shapes were checked
 * by `validateExecutionSandbox` before this runs.
 */
export function setExecutionSandbox(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  setList: (key: string, v: string[] | null | undefined, sep?: string) => void,
  deleteKeys: string[],
  s: NonNullable<ConfigUpdateInput['executionSandbox']>,
): void {
  set('execution.remote', s.remote);
  set('execution.sandbox.provider', s.provider);
  for (const [id, provider] of Object.entries(s.for ?? {})) {
    set(`execution.sandbox.for.${id}`, provider);
  }
  set('execution.sandbox.idleMinutes', s.idleMinutes);
  set('execution.sandbox.backstopExtraMinutes', s.backstopExtraMinutes);
  set('execution.sandbox.retainHours', s.retainHours);
  set('execution.sandbox.snapshotTtlHours', s.snapshotTtlHours);
  set('execution.sandbox.maxCostUsd', s.maxCostUsd);
  setList('execution.sandbox.egress.allow', s.egressAllow);
  set('execution.sandbox.region', s.region);
  set('execution.sandbox.template', s.template);
  set('execution.sandbox.cpu', s.cpu);
  set('execution.sandbox.memoryMb', s.memoryMb);
  for (const [name, value] of Object.entries(s.env ?? {})) {
    const key = `execution.sandbox.env.${name}`;
    if (value === null) deleteKeys.push(key);
    else if (value !== '') set(key, value);
  }
}
