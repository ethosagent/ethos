// Settings -> Execution -> Desktop rows for `SETTINGS_INDEX`, kept beside it rather than in it
// (`settings-index.ts` is at its size baseline). Desktop computer use
// (plan/phases/08-desktop-computer-use.md section Config surfaces). Ordinary page-Save rows:
// `config.get`/`config.update` carry the `desktop` block, and `formName` is the dotted path.

import type { SettingEntry } from './settings-index';

function row(key: string, label: string, advanced = false): SettingEntry {
  return {
    key,
    formName: key,
    label,
    category: 'execution',
    section: 'desktop',
    advanced,
    saves: 'page',
    status: null,
  };
}

export const DESKTOP_SETTINGS_ENTRIES: readonly SettingEntry[] = [
  row('desktop.enabled', 'Desktop enabled'),
  row('desktop.native', 'Native computer-use tools', true),
  row('desktop.image', 'Desktop image'),
  row('desktop.variant', 'Desktop variant'),
  row('desktop.resolution.width', 'Screen width'),
  row('desktop.resolution.height', 'Screen height'),
  row('desktop.network', 'Desktop network'),
  row('desktop.limits.memoryMb', 'Memory limit', true),
  row('desktop.limits.cpus', 'CPU limit', true),
  row('desktop.limits.shmMb', 'Shared memory', true),
  row('desktop.limits.pids', 'Process limit', true),
  row('desktop.idleTimeoutMin', 'Idle timeout'),
  row('desktop.maxStepsPerRun', 'Steps per run'),
  row('desktop.maxRunMinutes', 'Minutes per run'),
  row('desktop.settle.pollMs', 'Settle poll', true),
  row('desktop.settle.maxMs', 'Settle deadline', true),
  row('desktop.context.keepScreenshots', 'Screenshots kept', true),
  row('desktop.context.ceiling', 'Screenshot ceiling', true),
  row('desktop.takeover.waitMs', 'Take-over wait'),
  row('desktop.recording.frames', 'Record frames'),
  row('desktop.recording.video', 'Record video', true),
  row('desktop.recording.retainDays', 'Keep frames for'),
];
