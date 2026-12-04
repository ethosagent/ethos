// Settings -> Execution -> Goal verification rows for `SETTINGS_INDEX` (verifier-first goals Task F4), kept
// beside it rather than in it (`settings-index.ts` is at its size baseline). Ordinary page-Save rows:
// `config.get` / `config.update` carry the `goalVerifier` block and `formName` is `goalVerifier.<key>`.
// `goals.verifier.personalities` has no row: it is the personality editor's Execution-tab switch
// (`components/personality/ExecutionTab.tsx`). The three record keys (`images`, `families`,
// `channelApprovers`) are one `driver=value` text control each.

import type { SettingEntry } from './settings-index';

function row(path: string, label: string, keyTail = path, advanced = false): SettingEntry {
  return {
    key: `goals.verifier.${keyTail}`,
    formName: `goalVerifier.${path}`,
    label,
    category: 'execution',
    section: 'goal-verifier',
    advanced,
    saves: 'page',
    status: null,
  };
}

export const VERIFIER_SETTINGS_ENTRIES: readonly SettingEntry[] = [
  row('mode', 'Verifier mode'),
  row('smallGoalUsd', 'Small-goal budget'),
  row('skipOrigins', 'Origins that skip verification'),
  row('autoApprove', 'Auto-approve checks'),
  row('image', 'Check sandbox image'),
  row('images', 'Per-driver images', 'images.<driver>', true),
  row('memoryMb', 'Check memory', 'memoryMb', true),
  row('diskMb', 'Check disk', 'diskMb', true),
  row('maxVerifySec', 'Max verification time', 'maxVerifySec', true),
  row('judge.models', 'Judge models'),
  row('judge.sameFamily', 'Same-family judging'),
  row('families', 'Model families', 'families.<alias>', true),
  row('channelApprovers', 'Channel approvers', 'channelApprovers.<platform>'),
  row('evidenceRetentionDays', 'Evidence retention'),
  row('limits.listingBytes', 'Listing size limit', 'limits.listingBytes', true),
  row('limits.fileBytes', 'File size limit', 'limits.fileBytes', true),
  row('limits.utilityTimeoutSec', 'Utility timeout', 'limits.utilityTimeoutSec', true),
  row('limits.preludeTimeoutSec', 'Prelude timeout', 'limits.preludeTimeoutSec', true),
  row('limits.cpTimeoutSec', 'Copy-out timeout', 'limits.cpTimeoutSec', true),
  {
    key: null,
    formName: null,
    label: 'Prune evidence',
    category: 'execution',
    section: 'goal-verifier',
    advanced: false,
    saves: 'self',
    status: null,
    stateBacked: true,
    keyUnresolved:
      'An action (`goals.evidence.prune`, the web twin of `ethos goals evidence prune`); it writes no config key.',
  },
];
