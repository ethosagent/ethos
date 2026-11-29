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

import { EthosError } from '@ethosagent/types';
import {
  destroyWorkspace,
  formatProviderMetrics,
  hibernateWorkspace,
  reapPlans,
  type SandboxListEntry,
  type SandboxRefused,
  type SandboxRuntime,
  sandboxListDoc,
  showWorkspace,
} from '@ethosagent/wiring';
import { splitJson } from '../json-output';

// The logic lives in @ethosagent/wiring's sandbox-admin.ts, shared with the web
// `sandboxes.*` RPC (plan 08 Task 1.5.4, S17); this file parses and prints.

/** The subcommands; the web UI-parity test reads this list (apps/web/src/pages/__tests__/sandbox-ui-parity.test.ts). */
export const SANDBOX_SUBCOMMANDS = ['ls', 'show', 'hibernate', 'destroy', 'reap'] as const;

const USAGE =
  'Usage: ethos sandbox ls | show <key> | hibernate <key> | destroy <key> --yes [--force] | reap [--dry-run]  (add --json for JSON)';

export interface SandboxCommandDeps {
  openRuntime(): Promise<{ rt: SandboxRuntime; providers: readonly string[] }>;
  log(line: string): void;
  now?: () => number;
}

export type { SandboxListEntry };

const usage = (cause: string) => new EthosError({ code: 'INVALID_INPUT', cause, action: USAGE });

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

/** A shared-service refusal as the CLI's `EthosError` (`surface-throws-ethos-error`). */
function refusalError(r: SandboxRefused, key: string): EthosError {
  switch (r.reason) {
    case 'not-found':
      return new EthosError({
        code: 'NOT_FOUND',
        cause: r.cause,
        action: 'Run `ethos sandbox ls` to see the workspace keys.',
      });
    case 'provider-not-registered':
      return new EthosError({
        code: 'NOT_CONFIGURED',
        cause: r.cause,
        action:
          r.provider === 'fake'
            ? 'Set ETHOS_SANDBOX_FAKE=1 to register the dev fake provider.'
            : 'Install or enable that provider, then retry.',
      });
    case 'not-hibernated':
      return new EthosError({
        code: 'INVALID_INPUT',
        cause: r.cause,
        action: 'Only a running workspace on a provider that can hibernate can be hibernated.',
      });
    case 'confirm-required':
      return new EthosError({
        code: 'INVALID_INPUT',
        cause: r.cause,
        action: `Re-run with --yes: ethos sandbox destroy ${key} --yes`,
      });
    case 'goal-running':
      return new EthosError({
        code: 'INVALID_INPUT',
        cause: r.cause,
        action: 'Cancel the goal first, or add --force to destroy it anyway.',
      });
    case 'destroy-failed':
      return new EthosError({
        code: 'TOOL_EXECUTION_FAILED',
        cause: r.cause,
        action: 'Run `ethos sandbox show <key>` and retry; the orphan reaper retries on its own.',
      });
  }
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
  if (!sub || !(SANDBOX_SUBCOMMANDS as readonly string[]).includes(sub)) {
    throw usage(sub ? `unknown subcommand ${sub}` : 'a subcommand is required');
  }
  const { rt, providers } = await d.openRuntime();
  try {
    if (sub === 'ls') {
      const doc = await sandboxListDoc(rt, now);
      const summary = doc.providers.map((m) => `${m.provider}: ${formatProviderMetrics(m)}`);
      emit(doc, [...table(doc.workspaces), ...summary]);
      return;
    }
    if (sub === 'reap') {
      const dryRun = rest.includes('--dry-run');
      const plans = await reapPlans(rt, providers, { dryRun });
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
    if (sub === 'show') {
      const shown = await showWorkspace(rt, key, now);
      if (!shown.ok) throw refusalError(shown, key);
      const doc = shown.workspace;
      emit(
        doc,
        Object.entries(doc).map(([k, v]) => `${k.padEnd(20)} ${v === null ? '-' : String(v)}`),
      );
      return;
    }
    if (sub === 'hibernate') {
      const done = await hibernateWorkspace(rt, key, 'cli');
      if (!done.ok) throw refusalError(done, key);
      emit({ ok: true, key, state: 'hibernated' }, [`Hibernated ${key}.`]);
      return;
    }
    // destroy: a missing key is refused before --yes is checked, as it always was.
    const done = await destroyWorkspace(rt, key, {
      confirm: rest.includes('--yes'),
      force: rest.includes('--force'),
      by: 'cli',
    });
    if (!done.ok) throw refusalError(done, key);
    emit({ ok: true, key, state: 'destroyed' }, [`Destroyed ${key}.`]);
  } finally {
    await rt.dispose();
  }
}

async function realDeps(): Promise<SandboxCommandDeps> {
  const { ethosDir, readRawConfig, resolveSandbox } = await import('@ethosagent/config');
  const {
    composeSandboxWithPlugins,
    devSandboxProvidersFromEnv,
    sandboxProviderNames,
    sandboxRegistryWithPlugins,
  } = await import('@ethosagent/wiring');
  const { getSecretsResolver, getStorage } = await import('../wiring');
  const { ConsoleLogger } = await import('@ethosagent/logger');
  return {
    log: (line) => console.log(line),
    async openRuntime() {
      const storage = getStorage();
      const dataDir = ethosDir();
      const config = await readRawConfig(storage);
      const devProviders = devSandboxProvidersFromEnv(process.env);
      const secrets = await getSecretsResolver();
      const logger = new ConsoleLogger({ component: 'sandbox' });
      // Plugin providers too, so a plugin's workspaces can be listed and destroyed (plan 08 Wave 3).
      const plugins = await sandboxRegistryWithPlugins({
        storage,
        dataDir,
        devProviders,
        secrets,
        logger,
      });
      const rt = composeSandboxWithPlugins(plugins, {
        sandbox: config?.executionSandbox,
        dataDir,
        storage,
        secrets,
        logger,
        startReapers: false,
      });
      const cfg = resolveSandbox(config?.executionSandbox);
      const providers = sandboxProviderNames(cfg, await rt.rows());
      return { rt, providers };
    },
  };
}
