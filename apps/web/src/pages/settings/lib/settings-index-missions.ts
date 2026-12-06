// Settings → Automation → Missions rows for `SETTINGS_INDEX`, beside it like the initiatives rows.
// One row per control in `panes/automation-missions.tsx`. Not `config.yaml` keys: the constitution
// `missions` block, written through `rpc.missions.settingsSave`, so every row saves on its own.

import type { SettingEntry } from './settings-index';

function row(key: string, label: string): SettingEntry {
  return {
    key: `constitution.missions.${key}`,
    formName: null,
    label,
    category: 'automation',
    section: 'missions',
    advanced: false,
    saves: 'self',
    status: null,
    stateBacked: true,
  };
}

export const MISSIONS_SETTINGS_ENTRIES: readonly SettingEntry[] = [
  row('enabled', 'Missions enabled'),
  row('allowYolo', 'Let missions decide without asking'),
  row('maxUsdPerDay', 'Daily spend, all missions (USD)'),
  row('maxConcurrent', 'Missions running at once'),
  row('maxLevel', 'Highest level a mission may have'),
];
