// Settings -> Automation -> Eval suite rows for `SETTINGS_INDEX` (plan 02 Task F6), kept beside it
// rather than in it (`settings-index.ts` is at its size baseline). Ordinary page-Save rows:
// `config.get` / `config.update` carry the `evalSuite` block and `formName` is the dotted path.
// `evalSuite.alert.origin` is three controls (platform, chat id, bot key), so it is three rows. The
// SWE-bench rows are real and saved; their group is collapsed in the pane (decision U21), which does
// not change how they count.

import type { SettingEntry } from './settings-index';
import { EVOLUTION_SETTINGS_ENTRIES } from './settings-index-evolution';

function row(path: string, label: string, advanced = false): SettingEntry {
  return {
    key: `evalSuite.${path}`,
    formName: `evalSuite.${path}`,
    label,
    category: 'automation',
    section: 'eval-suite',
    advanced,
    saves: 'page',
    status: null,
  };
}

export const EVAL_SUITE_SETTINGS_ENTRIES: readonly SettingEntry[] = [
  row('suites', 'Suites to run'),
  row('maxConcurrency', 'Max concurrency', true),
  row('nightly.enabled', 'Nightly eval'),
  row('nightly.cron', 'Nightly schedule'),
  row('nightly.samplePerPersonality', 'Nightly sample per personality'),
  row('nightly.budgetUsd', 'Nightly budget'),
  row('weekly.enabled', 'Weekly eval'),
  row('weekly.cron', 'Weekly schedule'),
  row('weekly.attempts', 'Weekly attempts'),
  row('weekly.budgetUsd', 'Weekly budget'),
  row('alert.origin.platform', 'Alert destination'),
  row('alert.origin.chatId', 'Alert chat id'),
  row('alert.origin.botKey', 'Alert bot'),
  row('alert.onClean', 'Alert on a clean run'),
  row('public.swebenchVerified.enabled', 'SWE-bench Verified', true),
  row('public.swebenchVerified.cron', 'SWE-bench schedule', true),
  row('public.swebenchVerified.budgetUsd', 'SWE-bench budget', true),
  row('public.swebenchVerified.registry', 'SWE-bench image registry', true),
  row('public.swebenchVerified.graderWorkers', 'SWE-bench grader workers', true),
  row('public.swebenchVerified.allowDockerSocket', 'SWE-bench Docker socket access', true),
  row('public.swebenchVerified.sample', 'SWE-bench instances per run', true),
];

/** The Evolution rows then the eval-suite rows: the one spread `SETTINGS_INDEX` carries for both. */
export const EVOLUTION_AND_EVAL_SUITE_ENTRIES: readonly SettingEntry[] = [
  ...EVOLUTION_SETTINGS_ENTRIES,
  ...EVAL_SUITE_SETTINGS_ENTRIES,
];
