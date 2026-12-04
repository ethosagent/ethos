// Settings -> Execution -> Sandbox rows for `SETTINGS_INDEX` (plan 08-sandbox-providers Task 0.10),
// kept beside it rather than in it (`settings-index.ts` is at its size baseline). Ordinary
// page-Save rows: `config.get`/`config.update` carry the `executionSandbox` block and `formName`
// is its dotted path. The per-personality pin (`execution.sandbox.for.<id>`) is one generic row,
// as env uses <NAME>: the pane renders it per personality, beside the Execution tab's select.

import { sandboxProviderFieldRefs } from './sandbox-providers';
import type { SettingEntry } from './settings-index';

function row(key: string, formName: string, label: string, advanced = false): SettingEntry {
  return {
    key,
    formName,
    label,
    category: 'execution',
    section: 'sandbox',
    advanced,
    saves: 'page',
    status: null,
  };
}

export const SANDBOX_SETTINGS_ENTRIES: readonly SettingEntry[] = [
  row('execution.remote', 'executionSandbox.remote', 'Remote execution runs on'),
  row('execution.sandbox.provider', 'executionSandbox.provider', 'Sandbox provider'),
  row('execution.sandbox.for.<id>', 'executionSandbox.for.<id>', 'Personality sandbox pin'),
  row(
    'execution.sandbox.idleMinutes',
    'executionSandbox.idleMinutes',
    'Idle minutes before hibernate',
  ),
  row(
    'execution.sandbox.backstopExtraMinutes',
    'executionSandbox.backstopExtraMinutes',
    'Backstop extra minutes',
    true,
  ),
  row(
    'execution.sandbox.retainHours',
    'executionSandbox.retainHours',
    'Keep a finished workspace (hours)',
  ),
  row(
    'execution.sandbox.snapshotTtlHours',
    'executionSandbox.snapshotTtlHours',
    'Snapshot lifetime (hours)',
    true,
  ),
  row(
    'execution.sandbox.maxCostUsd',
    'executionSandbox.maxCostUsd',
    'Cost cap per workspace (USD)',
  ),
  row(
    'execution.sandbox.activity.bufferLines',
    'executionSandbox.activity.bufferLines',
    'Activity buffer (lines per workspace)',
  ),
  row('execution.sandbox.egress.allow', 'executionSandbox.egressAllow', 'Allowed egress hosts'),
  row('execution.sandbox.region', 'executionSandbox.region', 'Region'),
  row('execution.sandbox.template', 'executionSandbox.template', 'Template'),
  row('execution.sandbox.cpu', 'executionSandbox.cpu', 'CPUs', true),
  row('execution.sandbox.memoryMb', 'executionSandbox.memoryMb', 'Memory (MB)', true),
  row('execution.sandbox.env.<NAME>', 'executionSandbox.env.<NAME>', 'Environment variables'),
  // Credential proxy (plan 08 Wave 4), one row group per env binding, as env uses <NAME>.
  row(
    'execution.sandbox.proxy.<NAME>.enabled',
    'executionSandbox.proxy.<NAME>.enabled',
    'Proxy a secret outside the box',
  ),
  row('execution.sandbox.proxy.<NAME>.hosts', 'executionSandbox.proxy.<NAME>.hosts', 'Proxy hosts'),
  row(
    'execution.sandbox.proxy.<NAME>.header',
    'executionSandbox.proxy.<NAME>.header',
    'Proxy header',
    true,
  ),
  row(
    'execution.sandbox.proxy.<NAME>.prefix',
    'executionSandbox.proxy.<NAME>.prefix',
    'Proxy header prefix',
    true,
  ),
  // Plugin trust and the startup probe (plan 08 Wave 3, S13/S14).
  // Both trust lists render from one `TrustRow` (execution-sandbox-trust.tsx, group plugin-trust).
  {
    ...row(
      'execution.sandbox.trustedPlugins',
      'executionSandbox.trustedPlugins',
      'Trusted plugins',
    ),
    dynamicGroup: 'plugin-trust',
  },
  {
    ...row(
      'execution.trustedExecutionPlugins',
      'executionTrust.trustedExecutionPlugins',
      'Trusted execution-backend plugins',
    ),
    dynamicGroup: 'plugin-trust',
  },
  row(
    'execution.sandbox.probe',
    'executionSandbox.probe',
    'Probe first-party providers at startup',
    true,
  ),
  // One generic row for every loaded plugin provider's declared fields, as env uses <NAME>.
  row(
    'execution.sandbox.providers.<pluginId>/<name>.<key>',
    'executionSandbox.providers.<pluginId>/<name>.<key>',
    'Plugin provider settings',
  ),
  // Per-provider keys (plan 08 Task 1.2), one row per field of `SandboxProviderFields`.
  ...sandboxProviderFieldRefs().map((f) =>
    row(f.key, f.formName, f.label.label, f.label.advanced === true),
  ),
  // Workloads and git seeding (plan 08 Tasks 1.3, 1.4).
  row('execution.sandbox.workloads', 'executionSandbox.workloads', 'Work that runs in a sandbox'),
  row('execution.sandbox.seed.git.url', 'executionSandbox.seed.url', 'Seed repository URL'),
  row('execution.sandbox.seed.git.ref', 'executionSandbox.seed.ref', 'Seed branch or commit', true),
  row('execution.sandbox.seed.git.depth', 'executionSandbox.seed.depth', 'Seed clone depth', true),
  row(
    'execution.sandbox.seed.git.tokenSecret',
    'executionSandbox.seed.tokenSecret',
    'Seed clone token',
  ),
  row(
    'execution.sandbox.seed.reuseSnapshot',
    'executionSandbox.seed.reuseSnapshot',
    'Reuse seed snapshots',
    true,
  ),
];
