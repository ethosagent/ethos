// The spec a new or restored box is created with, and the handle a ledger row
// names: pure helpers of `SandboxLifecycleManager` (manager.ts `specFor`,
// `handleOf`). Tags carry the deployment id and a hash of the key, never the
// key itself. Pinned by `__tests__/manager.test.ts`.

import type { EgressPlan, SandboxHandle, SandboxSpec } from '@ethosagent/types';
import { workspaceHash } from './hash';
import type { SandboxRow } from './ledger-port';

export interface BoxSpecInput {
  template: string;
  cpu: number;
  memoryMb: number;
  region?: string;
  egress: EgressPlan;
  deploymentId: string;
  backstopIdleMs: number;
  fromSnapshot?: string;
  /** `execution.sandbox.retainHours` in ms (compose-sandbox.ts); absent: the provider default. */
  archiveAfterMs?: number;
}

/** What every new box is created with (`SandboxManagerOptions.spec`, from `execution.sandbox.*`). */
export type ManagerSpec = Omit<BoxSpecInput, 'deploymentId' | 'fromSnapshot'>;

export function boxSpec(key: string, s: BoxSpecInput): SandboxSpec {
  return {
    workspaceKey: key,
    template: s.template,
    cpu: s.cpu,
    memoryMb: s.memoryMb,
    ...(s.region !== undefined ? { region: s.region } : {}),
    egress: s.egress,
    tags: { 'ethos.deployment': s.deploymentId, 'ethos.workspace': workspaceHash(key) },
    backstopIdleMs: s.backstopIdleMs,
    ...(s.fromSnapshot !== undefined ? { fromSnapshot: s.fromSnapshot } : {}),
    ...(s.archiveAfterMs !== undefined ? { archiveAfterMs: s.archiveAfterMs } : {}),
  };
}

export function handleOfRow(row: SandboxRow): SandboxHandle {
  return {
    providerId: row.providerSandboxId ?? '',
    ...(row.region ? { region: row.region } : {}),
    ...(row.snapshotRef ? { snapshotRef: row.snapshotRef } : {}),
  };
}

/** The deployment's template placeholder when `execution.sandbox.template` is unset (compose-sandbox.ts). */
export const DEPLOYMENT_DEFAULT_TEMPLATE = 'default';

/**
 * The template an adapter should use: the operator's provider-level `override` first, then the
 * spec's template unless it is the placeholder (`undefined`: the provider's own default image).
 */
export function explicitTemplate(
  spec: Pick<SandboxSpec, 'template'>,
  override?: string,
): string | undefined {
  return override ?? (spec.template === DEPLOYMENT_DEFAULT_TEMPLATE ? undefined : spec.template);
}
