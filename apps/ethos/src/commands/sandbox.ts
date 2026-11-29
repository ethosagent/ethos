// `ethos sandbox` — operator view of the cloud sandbox workspaces (plan 08 Task 0.13).
//
//   ethos sandbox ls [--json]
//   ethos sandbox show <key> [--json]
//   ethos sandbox hibernate <key> [--json]
//   ethos sandbox destroy <key> --yes [--force] [--json]
//   ethos sandbox reap [--dry-run] [--json]
//
// It builds the same runtime a loop uses (`composeSandbox`, @ethosagent/wiring)
// without reapers, so every provider call goes through the lifecycle manager
// (plan 08 S4). `destroy` refuses without `--yes`, and refuses a `running`
// goal workspace without `--force`. Every failure is an `EthosError`. Pinned
// by `__tests__/sandbox-command.test.ts`.

import { EthosError, workloadKindOf } from '@ethosagent/types';
import { formatProviderMetrics, type SandboxRuntime } from '@ethosagent/wiring';
import { splitJson } from '../json-output';

const USAGE =
  'Usage: ethos sandbox ls | show <key> | hibernate <key> | destroy <key> --yes [--force] | reap [--dry-run]  (add --json for JSON)';

export interface SandboxCommandDeps {
  openRuntime(): Promise<{ rt: SandboxRuntime; providers: readonly string[] }>;
  log(line: string): void;
  now?: () => number;
}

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

const usage = (cause: string) => new EthosError({ code: 'INVALID_INPUT', cause, action: USAGE });

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

async function list(rt: SandboxRuntime, now: number): Promise<SandboxListEntry[]> {
  const out: SandboxListEntry[] = [];
  for (const row of await rt.rows()) {
    if (row.state === 'destroyed') continue;
    const m = rt.known(row.provider) ? await rt.managerFor(row.provider) : undefined;
    out.push({
      key: row.workspaceKey,
      provider: row.provider,
      state: row.state,
      region: row.region,
      providerSandboxId: row.providerSandboxId,
      activeMinutes: m ? round(m.activeSeconds(row.workspaceKey) / 60) : null,
      wallMinutes: round((now - row.createdAt) / 60_000),
      costUsd: m ? round(m.workspaceCostUsd(row.workspaceKey), 4) : null,
    });
  }
  return out;
}

function table(entries: SandboxListEntry[]): string[] {
  if (entries.length === 0) return ['No sandbox workspaces.'];
  const head = ['KEY', 'PROVIDER', 'STATE', 'REGION', 'ACTIVE MIN', 'WALL MIN', '$'];
  const rows = entries.map((e) => [
    e.key,
    e.provider,
    e.state,
    e.region ?? '-',
    e.activeMinutes === null ? '-' : String(e.activeMinutes),
    String(e.wallMinutes),
    e.costUsd === null ? '-' : e.costUsd.toFixed(4),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const fmt = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd();
  return [fmt(head), ...rows.map(fmt)];
}

async function managerForKey(rt: SandboxRuntime, key: string) {
  const row = (await rt.rows()).find((r) => r.workspaceKey === key);
  if (!row) {
    throw new EthosError({
      code: 'NOT_FOUND',
      cause: `no sandbox workspace ${key}`,
      action: 'Run `ethos sandbox ls` to see the workspace keys.',
    });
  }
  if (!rt.known(row.provider)) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: `workspace ${key} belongs to provider ${row.provider}, which is not registered in this process`,
      action:
        row.provider === 'fake'
          ? 'Set ETHOS_SANDBOX_FAKE=1 to register the dev fake provider.'
          : 'Install or enable that provider, then retry.',
    });
  }
  return { row, manager: await rt.managerFor(row.provider) };
}

export async function runSandbox(
  args: readonly string[],
  deps?: SandboxCommandDeps,
): Promise<void> {
  const d = deps ?? (await realDeps());
  const now = (d.now ?? Date.now)();
  const sub = args[0];
  const { json, args: rest } = splitJson(args.slice(1));
  const emit = (doc: unknown, lines: string[]) => {
    if (json) d.log(JSON.stringify(doc));
    else for (const l of lines) d.log(l);
  };
  if (!sub || !['ls', 'show', 'hibernate', 'destroy', 'reap'].includes(sub)) {
    throw usage(sub ? `unknown subcommand ${sub}` : 'a subcommand is required');
  }
  const { rt, providers } = await d.openRuntime();
  try {
    if (sub === 'ls') {
      const entries = await list(rt, now);
      const metrics = await rt.metrics();
      const summary = metrics.map((m) => `${m.provider}: ${formatProviderMetrics(m)}`);
      emit({ workspaces: entries, providers: metrics }, [...table(entries), ...summary]);
      return;
    }
    if (sub === 'reap') {
      const dryRun = rest.includes('--dry-run');
      const plans = [];
      for (const name of providers) {
        if (!rt.known(name)) continue;
        const plan = await (await rt.orphanReaperFor(name)).sweep({ dryRun });
        plans.push({
          provider: name,
          destroyOrphans: plan.destroyOrphans.map((h) => h.providerId),
          markLost: plan.markLost,
          hibernateStale: plan.hibernateStale,
          destroyRetained: plan.destroyRetained,
          deleteSeedSnapshots: plan.deleteSeedSnapshots.length,
        });
      }
      const verb = dryRun ? 'would' : 'did';
      const lines =
        plans.length === 0
          ? ['No sandbox provider is configured and registered; nothing to reap.']
          : plans.map(
              (p) =>
                `${p.provider}: ${verb} destroy ${p.destroyOrphans.length} orphan(s), mark ${p.markLost.length} lost, hibernate ${p.hibernateStale.length} stale, destroy ${p.destroyRetained.length} past retention`,
            );
      emit({ dryRun, providers: plans }, lines);
      return;
    }
    const key = rest.find((a) => !a.startsWith('--'));
    if (!key) throw usage(`sandbox ${sub} needs a workspace key`);
    const { row, manager } = await managerForKey(rt, key);
    if (sub === 'show') {
      const entry = (await list(rt, now)).find((e) => e.key === key);
      const doc = { ...row, ...(entry ?? {}) };
      emit(
        doc,
        Object.entries(doc).map(([k, v]) => `${k.padEnd(20)} ${v === null ? '-' : String(v)}`),
      );
      return;
    }
    if (sub === 'hibernate') {
      if (!(await manager.hibernate(key, 'cli'))) {
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `workspace ${key} was not hibernated (state ${row.state}; provider hibernate: ${manager.capabilities.hibernate})`,
          action: 'Only a running workspace on a provider that can hibernate can be hibernated.',
        });
      }
      emit({ ok: true, key, state: 'hibernated' }, [`Hibernated ${key}.`]);
      return;
    }
    // destroy
    if (!rest.includes('--yes')) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `destroying ${key} deletes its files for good`,
        action: `Re-run with --yes: ethos sandbox destroy ${key} --yes`,
      });
    }
    if (row.state === 'running' && workloadKindOf(key) === 'goals' && !rest.includes('--force')) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `workspace ${key} belongs to a goal and is running`,
        action: 'Cancel the goal first, or add --force to destroy it anyway.',
      });
    }
    if (!(await manager.destroy(key, 'cli'))) {
      throw new EthosError({
        code: 'TOOL_EXECUTION_FAILED',
        cause: `the provider did not destroy ${key}`,
        action: 'Run `ethos sandbox show <key>` and retry; the orphan reaper retries on its own.',
      });
    }
    emit({ ok: true, key, state: 'destroyed' }, [`Destroyed ${key}.`]);
  } finally {
    await rt.dispose();
  }
}

async function realDeps(): Promise<SandboxCommandDeps> {
  const { ethosDir, readRawConfig, resolveSandbox } = await import('@ethosagent/config');
  const {
    composeSandbox,
    DefaultSandboxProviderRegistry,
    devSandboxProvidersFromEnv,
    registerBuiltinSandboxProviders,
  } = await import('@ethosagent/wiring');
  const { getSecretsResolver, getStorage } = await import('../wiring');
  const { ConsoleLogger } = await import('@ethosagent/logger');
  return {
    log: (line) => console.log(line),
    async openRuntime() {
      const storage = getStorage();
      const dataDir = ethosDir();
      const config = await readRawConfig(storage);
      const registry = new DefaultSandboxProviderRegistry();
      const devProviders = devSandboxProvidersFromEnv(process.env);
      registerBuiltinSandboxProviders(registry, { devProviders, storage, dataDir });
      const rt = composeSandbox({
        sandbox: config?.executionSandbox,
        registry,
        dataDir,
        storage,
        secrets: await getSecretsResolver(),
        logger: new ConsoleLogger({ component: 'sandbox' }),
        startReapers: false,
      });
      const cfg = resolveSandbox(config?.executionSandbox);
      const rowProviders = (await rt.rows()).map((r) => r.provider);
      const providers = [
        ...new Set([
          ...(cfg.provider ? [cfg.provider] : []),
          ...Object.values(cfg.for),
          ...rowProviders,
        ]),
      ];
      return { rt, providers };
    },
  };
}
