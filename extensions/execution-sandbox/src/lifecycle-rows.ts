// Ledger row helpers for `SandboxLifecycleManager` (manager.ts), kept beside it so the manager
// stays within its size ceiling. Pure ledger writes: no provider call happens here.

import type { SandboxLedgerPort } from './ledger-port';

/** The box shape a new row records (`SandboxManagerOptions.spec`). */
export interface RowSpec {
  template: string;
  cpu: number;
  memoryMb: number;
  region?: string;
}

/**
 * Move the key's row to `creating` for `holder`: a fresh insert, or (`reset`) a reset of a
 * `lost`, `destroyed` or `error` row that clears its box, snapshot, secret epoch and retention.
 * False when another writer got there first (the caller refuses with `SandboxHolderError`).
 */
export function claimCreatingRow(
  ledger: SandboxLedgerPort,
  input: { key: string; provider: string; holder: string; now: number; reset: boolean },
  s: RowSpec,
): boolean {
  const { key, holder, now } = input;
  if (input.reset) {
    return ledger.transition(key, undefined, ['lost', 'destroyed', 'error'], 'creating', {
      providerSandboxId: null,
      snapshotRef: null,
      snapshotMode: null,
      snapshotExpiresAt: null,
      secretEpoch: 0,
      retainUntil: null,
      holder,
      holderHeartbeatAt: now,
      template: s.template,
      cpu: s.cpu,
      memoryMb: s.memoryMb,
      region: s.region ?? null,
    });
  }
  return ledger.insertCreating({
    workspaceKey: key,
    provider: input.provider,
    template: s.template,
    cpu: s.cpu,
    memoryMb: s.memoryMb,
    createdAt: now,
    holder,
    holderHeartbeatAt: now,
    ...(s.region !== undefined ? { region: s.region } : {}),
  });
}
