// The live sandbox policy keys (plan 08 S15): `idleMinutes`,
// `backstopExtraMinutes`, `retainHours`, `snapshotTtlHours`, `maxCostUsd` and
// (Wave 1.5) `activity.bufferLines` as `activityBufferLines`.
// The reapers, the manager and the goal port read them through `get()`;
// `refresh()` re-reads `config.yaml` only when `Storage.mtime` moved (the
// same mtime gate `ethos boot`'s config poll uses, `shouldReloadConfig` in
// apps/ethos/src/config-reload.ts) and re-parses it with the one config
// parser (`parseConfigYaml` + `resolveSandbox`). `composeSandbox`
// (compose-sandbox.ts) calls `refresh()` at the start of every 60 s idle
// reaper tick, so a Settings save applies within one tick. Every other
// `execution.sandbox.*` key is routing and applies at gateway restart.
// Pinned by `__tests__/sandbox-policy.test.ts`.

import {
  parseConfigYaml,
  type ResolvedSandboxConfig,
  resolveSandbox,
  type SandboxConfig,
} from '@ethosagent/config';
import type { Logger, Storage } from '@ethosagent/types';

/** The reaper tick the policy is re-read on. */
export const SANDBOX_POLICY_TICK_MS = 60_000;

export type SandboxPolicy = Pick<
  ResolvedSandboxConfig,
  | 'idleMinutes'
  | 'backstopExtraMinutes'
  | 'retainHours'
  | 'snapshotTtlHours'
  | 'maxCostUsd'
  | 'activityBufferLines'
>;

export interface SandboxPolicySource {
  get(): SandboxPolicy;
  /** Re-read `config.yaml` when its mtime moved; true when a new policy was loaded. */
  refresh(): Promise<boolean>;
}

/** The five live keys of one `execution.sandbox` block, defaults applied. */
export function policyOf(c: SandboxConfig | undefined): SandboxPolicy {
  const r = resolveSandbox(c);
  return {
    idleMinutes: r.idleMinutes,
    backstopExtraMinutes: r.backstopExtraMinutes,
    retainHours: r.retainHours,
    snapshotTtlHours: r.snapshotTtlHours,
    maxCostUsd: r.maxCostUsd,
    activityBufferLines: r.activityBufferLines,
  };
}

export function createSandboxPolicySource(opts: {
  storage: Storage;
  configPath: string;
  /** The block the process booted with. */
  initial: SandboxConfig | undefined;
  logger?: Logger;
}): SandboxPolicySource {
  let current = policyOf(opts.initial);
  // Seeded at creation: `initial` was parsed from this file, so its mtime is already applied.
  let lastMtime: Promise<number | null> | number | null = opts.storage
    .mtime(opts.configPath)
    .catch(() => null);
  return {
    get: () => current,
    async refresh() {
      const seen = await lastMtime;
      const mtime = await opts.storage.mtime(opts.configPath);
      if (mtime === null || mtime === seen) return false;
      const src = await opts.storage.read(opts.configPath);
      if (src === null) return false;
      let next: SandboxPolicy;
      try {
        next = policyOf(parseConfigYaml(src).executionSandbox);
      } catch (err) {
        // Mid-write or a parse error: keep the last good policy, retry next tick.
        opts.logger?.warn('sandbox policy: config.yaml did not parse; keeping the last policy', {
          error: String(err),
        });
        return false;
      }
      lastMtime = mtime;
      current = next;
      return true;
    },
  };
}
