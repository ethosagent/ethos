// Settings -> Execution -> Sandbox rows for `SETTINGS_INDEX` (plan 08-sandbox-providers Task 0.10),
// kept beside it rather than in it (`settings-index.ts` is at its size baseline). Ordinary
// page-Save rows: `config.get`/`config.update` carry the `executionSandbox` block and `formName`
// is its dotted path. The per-personality provider (`execution.sandbox.for.<id>`) has no row: it
// is edited on the personality editor's Execution tab (`SandboxProviderSelect`), not in Settings.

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
  row('execution.sandbox.egress.allow', 'executionSandbox.egressAllow', 'Allowed egress hosts'),
  row('execution.sandbox.region', 'executionSandbox.region', 'Region'),
  row('execution.sandbox.template', 'executionSandbox.template', 'Template'),
  row('execution.sandbox.cpu', 'executionSandbox.cpu', 'CPUs', true),
  row('execution.sandbox.memoryMb', 'executionSandbox.memoryMb', 'Memory (MB)', true),
  row('execution.sandbox.env.<NAME>', 'executionSandbox.env.<NAME>', 'Environment variables'),
];
