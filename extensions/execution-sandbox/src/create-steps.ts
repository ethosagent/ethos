import {
  type SandboxCapabilities,
  type SandboxHandle,
  type SandboxProvider,
  SandboxProviderError,
} from '@ethosagent/types';
import type { SandboxActivityEntry } from './activity-feed';
import { errText } from './errors';
import { collectExec } from './exec-stream';
import type { SandboxLedgerPort } from './ledger-port';
import type { SeedEngine, SeedPrep } from './seed';

/** What the create path's two helpers need from `SandboxLifecycleManager` (it stays the one writer). */
export interface CreateStepDeps {
  provider: SandboxProvider;
  providerName: string;
  capabilities: SandboxCapabilities;
  ledger: SandboxLedgerPort;
  clock: () => number;
  event(
    key: string,
    kind: string,
    ok: boolean,
    detail: string | null,
    t0?: number,
    entry?: SandboxActivityEntry,
  ): void;
  /** The provider's destroy, called by the manager only (single-owner.test.ts). */
  destroy(handle: SandboxHandle): Promise<void>;
  /** Drop the key from the manager's "verified running" set. */
  unverify(key: string): void;
}

/** The provider create plus the region check; any failure moves the row to `error`, once. */
export async function attemptCreate(
  d: CreateStepDeps,
  region: string | undefined,
  key: string,
  t0: number,
  create: () => Promise<SandboxHandle>,
): Promise<SandboxHandle> {
  try {
    const handle = await create();
    if (region === undefined || handle.region === undefined || handle.region === region) {
      return handle;
    }
    await d.destroy(handle);
    const why = `sandbox provider ${d.providerName} created the box in ${handle.region}, not ${region}`;
    throw new SandboxProviderError('region', false, why);
  } catch (err) {
    d.ledger.transition(key, undefined, ['creating'], 'error');
    d.event(key, 'create', false, errText(err), t0);
    throw err;
  }
}

/** Seed a fresh box; a failed seed removes the box (an unseeded box is not the configured workspace). */
export async function seedCreatedBox(
  d: CreateStepDeps,
  seed: SeedEngine,
  key: string,
  handle: SandboxHandle,
  prep: SeedPrep,
): Promise<void> {
  const snapshot = d.provider.snapshot?.bind(d.provider);
  try {
    await seed.apply({
      prep,
      provider: d.providerName,
      capabilities: d.capabilities,
      exec: (cmd, env) => collectExec(d.provider.exec(handle, cmd, { env })),
      ...(snapshot && d.capabilities.snapshot
        ? { capture: (ttl: number | null) => snapshot(handle, ttl) }
        : {}),
      record: (row) => d.ledger.recordSeedSnapshot(row),
      event: (kind, ok, detail) =>
        d.event(key, kind, ok, detail, undefined, { kind: 'seed', step: kind, ok }),
      now: d.clock,
    });
  } catch (err) {
    await d.destroy(handle);
    d.ledger.transition(key, undefined, ['running'], 'error');
    d.ledger.closeInterval(key, d.clock());
    d.unverify(key);
    throw err;
  }
}
