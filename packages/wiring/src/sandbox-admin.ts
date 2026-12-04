// The operator's view of the cloud sandboxes (plan 08 Task 1.5.4, S17): one
// service behind `ethos sandbox ls|show|hibernate|destroy|reap`, the doctor
// sandbox section, and the web `sandboxes.*` RPC and activity stream. Both
// surfaces call these functions, so they print the same numbers and apply the
// same refusals (`--yes` <-> `confirm`, `--force` <-> `force`). Pinned by
// `__tests__/sandbox-admin.test.ts` (CLI/RPC parity over one ledger).
//
//   - Every lifecycle call goes through the key's `SandboxLifecycleManager`
//     (plan 08 S4, extensions/execution-sandbox/src/__tests__/single-owner.test.ts);
//     nothing here touches a provider.
//   - Refusals are typed (`SandboxAdminRefusal`) with the cause text the CLI
//     always printed; each surface adds its own "what to do" line.
//   - `inspectWorkspace` is the operator's read-only peek: the same fixed
//     templates as `sandbox_inspect` (`planInspect`, extensions/tools-sandbox/src/argv.ts),
//     the same inspector (lease, wake only when asked, scrub with the bound
//     secrets: extensions/execution-sandbox/src/inspect.ts), and `job:`/`eval:`
//     keys refused exactly as the tool refuses them. Unlike the tool, the
//     caller is the operator, so `goal:` and `session:` keys of every
//     personality are readable: the CLI already lists them all.
//   - Every activity read here goes through `scrubbedActivity`
//     (extensions/execution-sandbox/src/activity-feed.ts): the bound values
//     resolved once per call or stream, re-applied at the edge. The feed is
//     already scrubbed when recorded (backend.ts, `createInjectedScrubber`;
//     activity-feed.ts, `redactString`), so this is a second pass for a value
//     bound after the line was recorded.

import { type ResolvedSandboxConfig, sandboxPluginOf } from '@ethosagent/config';
import {
  type ActivityReader,
  acceptsUnfilteredEgress,
  createSandboxInspector,
  type ProviderProbeResult,
  SANDBOX_WORKSPACE_ROOT,
  type SandboxActivityEvent,
  type SandboxLifecycleManager,
  type SandboxProviderMetrics,
  type SandboxRow,
  scrubbedActivity,
} from '@ethosagent/execution-sandbox';
import { findComputeRate } from '@ethosagent/pricing';
import { planInspect, type SandboxInspectOutcome } from '@ethosagent/tools-sandbox';
import type {
  SandboxCapabilities,
  SandboxProviderPricing,
  SandboxWorkloadKind,
  SecretsResolver,
} from '@ethosagent/types';
import { workloadKindOf } from '@ethosagent/types';
import type { SandboxCatalogItem, SandboxRuntime } from './compose-sandbox';

/** One `ethos sandbox ls` row (and one `sandboxes.list` row). */
export interface SandboxListEntry {
  key: string;
  provider: string;
  state: string;
  region: string | null;
  providerSandboxId: string | null;
  activeMinutes: number | null;
  wallMinutes: number;
  costUsd: number | null;
}

/** What `ethos sandbox show` prints: the ledger row, the list numbers, kind and last activity. */
export type SandboxWorkspaceDetail = SandboxRow &
  SandboxListEntry & {
    workloadKind: SandboxWorkloadKind | null;
    /** The newest feed event in this process (`null` in a process that ran no exec, e.g. the CLI). */
    lastActivityAt: number | null;
    lastActivityKind: string | null;
    /**
     * The credential proxy (plan 08 Wave 4), names and hosts only, never a value:
     * `NAME → hosts (outside the box)`, or `refused: provider cannot proxy (…)`; null = none.
     */
    credentialProxy: string | null;
  };

export type SandboxAdminRefusal =
  | 'not-found'
  | 'provider-not-registered'
  | 'confirm-required'
  | 'goal-running'
  | 'not-hibernated'
  | 'destroy-failed';

export interface SandboxRefused {
  ok: false;
  reason: SandboxAdminRefusal;
  /** The CLI's cause text, word for word. */
  cause: string;
  /** Set on `provider-not-registered`: the row's provider. */
  provider?: string;
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

const refused = (
  reason: SandboxAdminRefusal,
  cause: string,
  provider?: string,
): SandboxRefused => ({
  ok: false,
  reason,
  cause,
  ...(provider !== undefined ? { provider } : {}),
});

function entryOf(row: SandboxRow, m: SandboxLifecycleManager | undefined, now: number) {
  return {
    key: row.workspaceKey,
    provider: row.provider,
    state: row.state,
    region: row.region,
    providerSandboxId: row.providerSandboxId,
    activeMinutes: m ? round(m.activeSeconds(row.workspaceKey) / 60) : null,
    wallMinutes: round((now - row.createdAt) / 60_000),
    costUsd: m ? round(m.workspaceCostUsd(row.workspaceKey), 4) : null,
  };
}

/** Every workspace not yet destroyed. A row on an unregistered provider has no active/cost. */
export async function listWorkspaces(rt: SandboxRuntime, now: number): Promise<SandboxListEntry[]> {
  const out: SandboxListEntry[] = [];
  for (const row of await rt.rows()) {
    if (row.state === 'destroyed') continue;
    const m = rt.known(row.provider) ? await rt.managerFor(row.provider) : undefined;
    out.push(entryOf(row, m, now));
  }
  return out;
}

/** `ethos sandbox ls --json` and `sandboxes.list`: the rows plus per-provider metrics. */
export async function sandboxListDoc(
  rt: SandboxRuntime,
  now: number,
): Promise<{ workspaces: SandboxListEntry[]; providers: SandboxProviderMetrics[] }> {
  return { workspaces: await listWorkspaces(rt, now), providers: await rt.metrics() };
}

/** The refusal both inspect surfaces give a `job:` or `eval:` key (maintainer decision, Task 1.5.2). */
export function refusedKind(key: string): { status: 'refused'; reason: string } | null {
  const kind = workloadKindOf(key);
  return kind === 'jobs' || kind === 'evals'
    ? { status: 'refused', reason: 'job: and eval: workspaces cannot be inspected' }
    : null;
}

/** The key's row and the manager that owns it, or why there is none. */
export async function locateWorkspace(
  rt: Pick<SandboxRuntime, 'row' | 'known' | 'managerFor'>,
  key: string,
): Promise<{ ok: true; row: SandboxRow; manager: SandboxLifecycleManager } | SandboxRefused> {
  const row = await rt.row(key);
  if (!row) return refused('not-found', `no sandbox workspace ${key}`);
  if (!rt.known(row.provider)) {
    return refused(
      'provider-not-registered',
      `workspace ${key} belongs to provider ${row.provider}, which is not registered in this process`,
      row.provider,
    );
  }
  return { ok: true, row, manager: await rt.managerFor(row.provider) };
}

export async function showWorkspace(
  rt: SandboxRuntime,
  key: string,
  now: number,
): Promise<{ ok: true; workspace: SandboxWorkspaceDetail } | SandboxRefused> {
  const found = await locateWorkspace(rt, key);
  if (!found.ok) return found;
  const last = rt.activity.tail(key, 1)[0];
  return {
    ok: true,
    workspace: {
      ...found.row,
      ...entryOf(found.row, found.manager, now),
      workloadKind: workloadKindOf(key),
      lastActivityAt: last?.ts ?? null,
      lastActivityKind: last?.kind ?? null,
      credentialProxy: credentialProxyLine(rt, found.row.provider),
    },
  };
}

/** `NAME → host, host`: the one wording of a proxied binding (show, doctor, health). */
const proxySummary = (p: { name: string; hosts: readonly string[] }) =>
  `${p.name} → ${p.hosts.join(', ')}`;

/** One line naming each proxied binding and its hosts (never a value), and whether it binds. */
export function credentialProxyLine(
  rt: Pick<SandboxRuntime, 'proxied' | 'credentialProxyOf'>,
  provider: string,
): string | null {
  if (rt.proxied.length === 0) return null;
  const what = rt.proxied.map(proxySummary).join('; ');
  return rt.credentialProxyOf(provider) === true
    ? `${what} (outside the box)`
    : `refused: provider cannot proxy (${what})`;
}

/** Park a running workspace. `by` is the ledger reason (`cli` or `web`). */
export async function hibernateWorkspace(
  rt: SandboxRuntime,
  key: string,
  by: string,
): Promise<{ ok: true; key: string; state: 'hibernated' } | SandboxRefused> {
  const found = await locateWorkspace(rt, key);
  if (!found.ok) return found;
  if (!(await found.manager.hibernate(key, by))) {
    return refused(
      'not-hibernated',
      `workspace ${key} was not hibernated (state ${found.row.state}; provider hibernate: ${found.manager.capabilities.hibernate})`,
    );
  }
  return { ok: true, key, state: 'hibernated' };
}

/** Destroy a workspace. Refused without `confirm`; a running `goal:` box also needs `force`. */
export async function destroyWorkspace(
  rt: SandboxRuntime,
  key: string,
  opts: { confirm: boolean; force: boolean; by: string },
): Promise<{ ok: true; key: string; state: 'destroyed' } | SandboxRefused> {
  const found = await locateWorkspace(rt, key);
  if (!found.ok) return found;
  if (!opts.confirm) {
    return refused('confirm-required', `destroying ${key} deletes its files for good`);
  }
  if (found.row.state === 'running' && workloadKindOf(key) === 'goals' && !opts.force) {
    return refused('goal-running', `workspace ${key} belongs to a goal and is running`);
  }
  if (!(await found.manager.destroy(key, opts.by))) {
    return refused('destroy-failed', `the provider did not destroy ${key}`);
  }
  return { ok: true, key, state: 'destroyed' };
}

/** The providers `ethos sandbox reap` sweeps: the configured ones plus any a row names. */
export function sandboxProviderNames(cfg: ResolvedSandboxConfig, rows: readonly SandboxRow[]) {
  return [
    ...new Set([
      ...(cfg.provider ? [cfg.provider] : []),
      ...Object.values(cfg.for),
      ...rows.map((r) => r.provider),
    ]),
  ];
}

export interface SandboxReapPlan {
  provider: string;
  destroyOrphans: string[];
  markLost: string[];
  hibernateStale: string[];
  destroyRetained: string[];
  deleteSeedSnapshots: number;
}

/** One orphan-reaper sweep per registered provider; `dryRun` plans with no lifecycle call. */
export async function reapPlans(
  rt: SandboxRuntime,
  providers: readonly string[],
  opts: { dryRun: boolean },
): Promise<SandboxReapPlan[]> {
  const plans: SandboxReapPlan[] = [];
  for (const name of providers) {
    if (!rt.known(name)) continue;
    const plan = await (await rt.orphanReaperFor(name)).sweep({ dryRun: opts.dryRun });
    plans.push({
      provider: name,
      destroyOrphans: plan.destroyOrphans.map((h) => h.providerId),
      markLost: plan.markLost,
      hibernateStale: plan.hibernateStale,
      destroyRetained: plan.destroyRetained,
      deleteSeedSnapshots: plan.deleteSeedSnapshots.length,
    });
  }
  return plans;
}

export interface SandboxProviderHealth {
  name: string;
  registered: boolean;
  /** `null` when not registered (nothing to ask). */
  available: boolean | null;
  credentials: string;
  region: string;
  /** From the ledger; absent when there is none yet. */
  metrics?: SandboxProviderMetrics;
  /** The provider keeps snapshots until deleted (`capabilities.snapshotTtlMs === null`). */
  snapshotsNeverExpire?: boolean;
  /** Warnings an operator must see (`providerHealthNotes`): unenforced egress, not offered, not live-verified. */
  notes?: string[];
  /** Plan 08 Wave 3: where the provider comes from and whether the plugin trust gate passes it. */
  source?: SandboxCatalogItem['source'];
  trusted?: boolean;
  /** The adapter's declared capabilities and those left after the stored probe. */
  declared?: SandboxCapabilities;
  effective?: SandboxCapabilities;
  /** The stored startup probe; `pending` when it applies and has not run; absent when it does not apply. */
  probe?: ProviderProbeResult | 'pending';
  /** A plugin provider's compute rate: its own declaration, or `unknown` ($0, reported). */
  pricing?: { basis: 'plugin-declared'; rate: SandboxProviderPricing } | { basis: 'unknown' };
}

/**
 * The provider facts doctor and `sandboxes.health` warn about, in one wording: egress the provider
 * declares it cannot enforce (`capabilities.egress: 'none'`, so `egressPlan` reports every plan
 * `honoured: false`; such a first-party adapter refuses every workspace unless
 * `execution.sandbox.providers.<name>.acceptUnfilteredEgress` is true), a built-in that is not
 * offered yet (refused as the active provider), an adapter never run against its vendor, and a
 * saved provider key its factory refused (`SandboxCatalogItem.configError`), and cost the vendor
 * bills but Ethos does not count (`ComputeRate.unpricedWhileHibernated`, pinned by
 * `packages/wiring/src/__tests__/sandbox-builtins.test.ts`).
 */
export function providerHealthNotes(
  entry: Pick<
    SandboxCatalogItem,
    'name' | 'capabilities' | 'offered' | 'liveVerified' | 'configError'
  > &
    Partial<
      Pick<SandboxCatalogItem, 'trusted' | 'probe' | 'probed' | 'unclaimedKeys' | 'settingErrors'>
    >,
  providerConfig: Readonly<Record<string, string>> | undefined,
): string[] {
  const notes: string[] = [];
  if (entry.trusted === false) {
    notes.push(
      `plugin not trusted: add '${sandboxPluginOf(entry.name)}' to execution.sandbox.trustedPlugins (exec refused)`,
    );
  }
  notes.push(...probeNotes(entry));
  for (const key of entry.unclaimedKeys ?? []) {
    notes.push(`unclaimed key ${key}: not a setting this provider declares; ignored`);
  }
  for (const e of entry.settingErrors ?? []) notes.push(`setting refused: ${e}`);
  if (entry.configError !== undefined) notes.push(`config refused: ${entry.configError}`);
  if (entry.capabilities.egress === 'none') {
    notes.push(
      acceptsUnfilteredEgress(providerConfig)
        ? 'egress NOT enforced (acceptUnfilteredEgress is on): no network policy and no cloud metadata deny floor'
        : 'egress cannot be enforced: every workspace is refused until acceptUnfilteredEgress is set',
    );
  }
  if (!entry.offered) {
    notes.push(
      'not offered yet: needs a live exec check before use; refused as the active provider',
    );
  }
  const unpriced = findComputeRate(entry.name)?.unpricedWhileHibernated;
  if (unpriced !== undefined) notes.push(unpriced);
  if (!entry.liveVerified) notes.push('not live-verified against the real provider');
  return notes;
}

/**
 * The credential proxy as operator notes (plan 08 Wave 4), names and hosts only, never a value:
 * each enabled binding, whether this provider injects it outside the box (its effective
 * `credentialProxy`, the catalog's `credentialProxySupported`), and each refused entry.
 */
export function proxyHealthNotes(
  cfg: Pick<ResolvedSandboxConfig, 'proxy'>,
  canProxy: boolean,
): string[] {
  const notes: string[] = [];
  for (const [name, p] of Object.entries(cfg.proxy)) {
    if (p.error !== undefined) {
      notes.push(`credential proxy ${name} refused until fixed: ${p.error} (exec refused)`);
    } else if (p.enabled) {
      notes.push(
        canProxy
          ? `credential proxy: ${proxySummary({ name, hosts: p.hosts })} (outside the box)`
          : `credential proxy: ${name} refused: provider cannot proxy (exec refused, never put in env)`,
      );
    }
  }
  return notes;
}

/** What the startup probe says about a provider, as operator notes (plan 08 S13). */
function probeNotes(entry: Partial<Pick<SandboxCatalogItem, 'trusted' | 'probe' | 'probed'>>) {
  const p = entry.probe;
  if (!entry.probed || entry.trusted === false) return [];
  if (!p) return ['startup capability probe has not run yet (it runs at the next start)'];
  if (p.status === 'failed') {
    return [
      `startup probe FAILED at ${p.failure?.step}: ${p.failure?.error}; not offered (exec refused)`,
    ];
  }
  return p.findings.map(
    (f) =>
      `probe downgraded ${f.capability}: declared ${String(f.declared)}, effective ${String(f.effective)} (${f.reason})`,
  );
}

/** The doctor sandbox section (`ethos doctor`) and `sandboxes.health`. */
export interface SandboxDoctorReport {
  /** False → the section prints nothing. */
  shown: boolean;
  devProviderActive: boolean;
  providers: SandboxProviderHealth[];
  rowsByState: Record<string, number>;
  /** Boxes the orphan reaper would destroy; `null` when there is no ledger yet. */
  orphans: number | null;
  lostGoals: number;
}

/**
 * The doctor report. `rt` is the runtime over the ledger (absent when there is no
 * `sandboxes.db` yet: doctor never creates one), `catalog` the registered providers with a
 * bounded `isAvailable()`. The orphan count is a dry-run sweep (one read-only `list` per
 * provider, no lifecycle call).
 */
export async function sandboxHealth(input: {
  cfg: ResolvedSandboxConfig;
  devProviders: readonly string[];
  catalog: readonly SandboxCatalogItem[];
  rt: SandboxRuntime | undefined;
}): Promise<SandboxDoctorReport> {
  const { cfg, rt } = input;
  const names = sandboxProviderNames(cfg, []);
  const empty: SandboxDoctorReport = {
    shown: false,
    devProviderActive: input.devProviders.length > 0,
    providers: [],
    rowsByState: {},
    orphans: null,
    lostGoals: 0,
  };
  if (names.length === 0 && !rt) return empty;
  const catalog = new Map(input.catalog.map((e) => [e.name, e]));
  const [rows, metricList] = await Promise.all([
    rt ? rt.rows() : ([] as SandboxRow[]),
    rt ? rt.metrics() : ([] as SandboxProviderMetrics[]),
  ]);
  const metrics = new Map(metricList.map((m) => [m.provider, m]));
  const rowsByState: Record<string, number> = {};
  for (const r of rows) rowsByState[r.state] = (rowsByState[r.state] ?? 0) + 1;
  const providers: SandboxProviderHealth[] = [];
  const sweeps: Array<Promise<number>> = [];
  for (const name of new Set([...names, ...rows.map((r) => r.provider)])) {
    const entry = catalog.get(name);
    if (!entry) {
      providers.push({ name, registered: false, available: null, credentials: '-', region: '-' });
      continue;
    }
    const regions = entry.capabilities.regions;
    const pinnable =
      regions === 'operator' || (Array.isArray(regions) && regions.includes(cfg.region ?? ''));
    const m = metrics.get(name);
    const health: SandboxProviderHealth = {
      name,
      registered: true,
      available: entry.available,
      ...(m ? { metrics: m } : {}),
      snapshotsNeverExpire: entry.capabilities.snapshotTtlMs === null,
      notes: [
        ...providerHealthNotes(entry, cfg.providers[name]),
        ...proxyHealthNotes(cfg, entry.capabilities.credentialProxy),
      ],
      source: entry.source,
      trusted: entry.trusted,
      declared: entry.declared,
      effective: entry.capabilities,
      ...(entry.probed ? { probe: entry.probe ?? 'pending' } : {}),
      ...(entry.source === 'plugin'
        ? {
            pricing: entry.pricing
              ? { basis: 'plugin-declared' as const, rate: entry.pricing }
              : { basis: 'unknown' as const },
          }
        : {}),
      credentials: 'none required',
      region:
        cfg.region === undefined
          ? 'not pinned'
          : `${cfg.region}: ${pinnable ? 'supported' : 'NOT supported (exec refused)'}`,
    };
    providers.push(health);
    if (rt?.known(name)) {
      sweeps.push(
        isolated(health, 'orphan check', 0, async () => {
          const plan = await (await rt.orphanReaperFor(name)).sweep({ dryRun: true });
          return plan.destroyOrphans.length;
        }),
      );
    }
  }
  // The dry-run sweeps (one provider `list` each) are independent: run them together.
  const orphans = rt ? (await Promise.all(sweeps)).reduce((n, c) => n + c, 0) : null;
  const lostGoals = rows.filter(
    (r) => r.state === 'lost' && workloadKindOf(r.workspaceKey) === 'goals',
  ).length;
  return { ...empty, shown: true, providers, rowsByState, orphans, lostGoals };
}

/**
 * One provider call in the health report, isolated: a provider that throws (a plugin's server
 * down) adds a `<what> failed` note to its own row and answers `fallback`, so it cannot take the
 * report down.
 */
async function isolated<T>(
  health: SandboxProviderHealth,
  what: string,
  fallback: T,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (err) {
    health.notes?.push(`${what} failed: ${String(err)}`);
    return fallback;
  }
}

/** The runtime's feed as every edge consumer reads it: scrubbed with the bound values (once). */
export function edgeActivity(
  rt: Pick<SandboxRuntime, 'activity' | 'boundEnv'>,
  secrets: SecretsResolver,
): Promise<ActivityReader> {
  return scrubbedActivity(rt.activity, rt.boundEnv, secrets);
}

/** The last `n` feed events for a key, scrubbed (`sandboxes.activityTail`). */
export async function activityTail(
  rt: Pick<SandboxRuntime, 'activity' | 'boundEnv'>,
  key: string,
  n: number,
  secrets: SecretsResolver,
): Promise<SandboxActivityEvent[]> {
  return (await edgeActivity(rt, secrets)).tail(key, n);
}

/** The operator's inspect request: the tool's arguments minus `workspace`, ops as listed. */
export interface SandboxAdminInspectArgs {
  op: 'ls' | 'cat' | 'tail' | 'git';
  path?: string;
  lines?: number;
  git?: 'status' | 'diff' | 'log';
  stat?: boolean;
  wake?: boolean;
  maxBytes?: number;
}

export type SandboxAdminInspectOutcome =
  | SandboxInspectOutcome
  | { status: 'invalid'; field: string; error: string };

/** A read-only look inside a workspace for the operator (see the header for the rules). */
export async function inspectWorkspace(
  rt: SandboxRuntime,
  key: string,
  args: SandboxAdminInspectArgs,
  secrets: SecretsResolver,
): Promise<SandboxAdminInspectOutcome> {
  const refusal = refusedKind(key);
  if (refusal) return refusal;
  const planned = planInspect(
    { ...args, workspace: key },
    {
      root: SANDBOX_WORKSPACE_ROOT,
      gitDir: rt.seedDir ?? SANDBOX_WORKSPACE_ROOT,
      bufferLines: rt.policy.get().activityBufferLines,
    },
  );
  if (!planned.ok) return { status: 'invalid', field: planned.field, error: planned.error };
  const found = await locateWorkspace(rt, key);
  if (!found.ok || found.row.state === 'destroyed') return { status: 'not-found' };
  const inspector = createSandboxInspector({ env: rt.boundEnv, secrets });
  return inspector.inspect(found.manager, key, planned.plan, { wake: planned.wake });
}
