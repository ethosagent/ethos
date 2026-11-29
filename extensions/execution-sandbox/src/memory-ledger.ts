// In-memory `SandboxLedgerPort` for tests and the contract kit. Same contract
// as `SQLiteSandboxLedger`, pinned by both running `ledgerPortSuite`.

import { randomUUID } from 'node:crypto';
import {
  type NewSandboxRow,
  newRow,
  type ProviderProbeResult,
  type SandboxEvent,
  type SandboxInterval,
  SandboxIntervalOpenError,
  type SandboxLedgerPort,
  type SandboxRow,
  type SandboxRowPatch,
  type SandboxState,
  type SeedSnapshotRow,
} from './ledger-port';

export function createMemoryLedger(opts: { deploymentId?: string } = {}): SandboxLedgerPort {
  let deployment = opts.deploymentId ?? null;
  // Insertion order of the Map is the rowid tie-break.
  const rows = new Map<string, SandboxRow>();
  const intervals: SandboxInterval[] = [];
  const events: SandboxEvent[] = [];
  const seeds = new Map<string, SeedSnapshotRow>();
  const probes = new Map<string, ProviderProbeResult>();
  const clone = (r: ProviderProbeResult): ProviderProbeResult => structuredClone(r);
  let nextInterval = 1;
  const seedKey = (p: string, u: string, c: string) => `${p}\u0000${u}\u0000${c}`;
  const copy = (r: SandboxRow | undefined): SandboxRow | null => (r ? { ...r } : null);
  const of = (provider?: string) => (r: { provider: string }) =>
    provider === undefined || r.provider === provider;
  const ordered = (list: SandboxRow[]) =>
    list
      .map((r, i) => ({ r, i }))
      .sort((a, b) => a.r.createdAt - b.r.createdAt || a.i - b.i)
      .map(({ r }) => ({ ...r }));

  return {
    deploymentId() {
      deployment ??= randomUUID();
      return deployment;
    },
    getByKey: (key) => copy(rows.get(key)),
    findByProviderId(provider, id) {
      for (const r of rows.values()) {
        if (r.provider === provider && r.providerSandboxId === id && r.state !== 'destroyed') {
          return { ...r };
        }
      }
      return null;
    },
    insertCreating(row: NewSandboxRow) {
      if (rows.has(row.workspaceKey)) return false;
      rows.set(row.workspaceKey, newRow(row));
      return true;
    },
    claim(key, holder, staleMs, now) {
      const r = rows.get(key);
      if (!r) return false;
      const free =
        r.holder === null ||
        r.holder === holder ||
        r.holderHeartbeatAt === null ||
        r.holderHeartbeatAt <= now - staleMs;
      if (!free) return false;
      r.holder = holder;
      r.holderHeartbeatAt = now;
      return true;
    },
    heartbeat(key, holder, now) {
      const r = rows.get(key);
      if (!r || r.holder !== holder) return false;
      r.holderHeartbeatAt = now;
      return true;
    },
    heartbeatMany(held, now) {
      return held.filter(([key, holder]) => !this.heartbeat(key, holder, now)).map(([k]) => k);
    },
    transition(key, holder, from: readonly SandboxState[], to, patch: SandboxRowPatch = {}) {
      const r = rows.get(key);
      if (!r || !from.includes(r.state)) return false;
      if (holder !== undefined && r.holder !== holder) return false;
      Object.assign(r, patch, { state: to });
      return true;
    },
    patch(key, patch) {
      const r = rows.get(key);
      if (r) Object.assign(r, patch);
    },
    openInterval(key, startedAt, cause, vcpu, memoryMb) {
      if (intervals.some((i) => i.workspaceKey === key && i.endedAt === null)) {
        throw new SandboxIntervalOpenError(key);
      }
      intervals.push({
        id: nextInterval++,
        workspaceKey: key,
        startedAt,
        endedAt: null,
        cause,
        vcpu,
        memoryMb,
      });
    },
    closeInterval(key, endedAt) {
      const open = intervals.find((i) => i.workspaceKey === key && i.endedAt === null);
      if (open) open.endedAt = endedAt;
    },
    intervals: (key) =>
      intervals
        .filter((i) => i.workspaceKey === key)
        .sort((a, b) => a.startedAt - b.startedAt || a.id - b.id)
        .map((i) => ({ ...i })),
    openIntervalStart: (key) =>
      intervals.find((i) => i.workspaceKey === key && i.endedAt === null)?.startedAt ?? null,
    listByState: (states, provider) =>
      ordered([...rows.values()].filter((r) => states.includes(r.state) && of(provider)(r))),
    recordEvent(event) {
      events.push({ ...event });
    },
    events: (key) => events.filter((e) => e.workspaceKey === key).map((e) => ({ ...e })),
    providerStats(provider) {
      const mine = new Set(
        [...rows.values()].filter((r) => r.provider === provider).map((r) => r.workspaceKey),
      );
      const stats = {
        workspaces: [...rows.values()].filter(
          (r) => r.provider === provider && r.state !== 'destroyed',
        ).length,
        restoreDurationsMs: [] as number[],
        pauseRefusals: 0,
        downgrades: 0,
        seedSnapshots: [...seeds.values()].filter((x) => x.provider === provider).length,
      };
      for (const e of events) {
        if (!mine.has(e.workspaceKey)) continue;
        if (e.kind === 'restore' && e.ok && e.durationMs !== null) {
          stats.restoreDurationsMs.push(e.durationMs);
        } else if (e.kind === 'hibernate' && !e.ok && e.detail !== 'not_found') {
          stats.pauseRefusals++;
        } else if (e.kind === 'downgrade') stats.downgrades++;
      }
      return stats;
    },
    seedSnapshot(provider, urlHash, commitSha, now) {
      const s = seeds.get(seedKey(provider, urlHash, commitSha));
      if (!s || (s.expiresAt !== null && s.expiresAt <= now)) return null;
      return { ...s };
    },
    recordSeedSnapshot(row) {
      seeds.set(seedKey(row.provider, row.urlHash, row.commitSha), { ...row });
    },
    expiredSeedSnapshots: (now, provider) =>
      [...seeds.values()]
        .filter((s) => s.expiresAt !== null && s.expiresAt <= now && of(provider)(s))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((s) => ({ ...s })),
    listSeedSnapshots: (provider) =>
      [...seeds.values()]
        .filter(of(provider))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((s) => ({ ...s })),
    deleteSeedSnapshot(provider, urlHash, commitSha) {
      seeds.delete(seedKey(provider, urlHash, commitSha));
    },
    setRetainUntil(key, at) {
      const r = rows.get(key);
      if (r) r.retainUntil = at;
    },
    dueForDestroy: (now, provider) =>
      ordered(
        [...rows.values()].filter(
          (r) =>
            r.state !== 'destroyed' &&
            r.retainUntil !== null &&
            r.retainUntil <= now &&
            of(provider)(r),
        ),
      ),
    providerProbe(provider, version) {
      const r = probes.get(seedKey(provider, version, ''));
      return r ? clone(r) : null;
    },
    recordProviderProbe(result) {
      probes.set(seedKey(result.provider, result.version, ''), clone(result));
    },
  };
}
