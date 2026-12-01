// Settings -> Automation -> Evolution rows for `SETTINGS_INDEX` (plan 05 Task F4), kept beside it
// rather than in it (`settings-index.ts` is at its size baseline). Ordinary page-Save rows:
// `config.get` / `config.update` carry the `evolution` block and `formName` is the dotted path.
// `evolution.personalities` has no row: it is the personality editor's "Evolve this personality"
// switch (`pages/personalities/LearningTab.tsx`).

import type { SettingEntry } from './settings-index';

function row(path: string, label: string, advanced = false): SettingEntry {
  return {
    key: `evolution.${path}`,
    formName: `evolution.${path}`,
    label,
    category: 'automation',
    section: 'evolution',
    advanced,
    saves: 'page',
    status: null,
  };
}

export const EVOLUTION_SETTINGS_ENTRIES: readonly SettingEntry[] = [
  row('enabled', 'Harness evolution'),
  row('evalMode', 'Eval mode'),
  row('mutatorModel', 'Mutator model'),
  row('maxGenerations', 'Max generations'),
  row('childrenPerGeneration', 'Children per generation'),
  row('smokeTasks', 'Smoke tasks', true),
  row('maxTrainTasks', 'Max train tasks'),
  row('maxCostUsdPerGeneration', 'Max cost per generation'),
  row('maxCostUsdPerRun', 'Max cost per run'),
  row('patience', 'Patience'),
  row('heldout.perRun', 'Held-out contenders per run', true),
  row('heldout.maxQueriesPerVersion', 'Held-out queries per suite version', true),
  row('heldout.minDelta', 'Held-out minimum delta', true),
  row('heldout.minVerifiedShare', 'Held-out minimum verified share', true),
  row('heldout.maxCostRatio', 'Held-out max cost ratio', true),
];
