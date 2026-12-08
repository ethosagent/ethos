import type { MissionGoalPhase } from '@ethosagent/web-contracts';

// The semantic tone of a goal phase on the mission page (DESIGN.md: a semantic colour only signals
// status and is always paired with its ✓/✗/⏳ icon, never alone). `neutral` is --text-secondary.

export type LiveTone = 'neutral' | 'success' | 'warning' | 'error';

export function phaseTone(phase: MissionGoalPhase, ethosBug?: boolean): LiveTone {
  if (ethosBug === true) return 'error';
  switch (phase) {
    case 'done':
      return 'success';
    case 'failed':
    case 'blocked':
      return 'error';
    case 'skipped':
    case 'awaiting_checks':
    case 'in_review':
    case 'diagnosing':
      return 'warning';
    default:
      return 'neutral';
  }
}

/** The icon for a tone when no phase is named (a feed row, a now line about the mission). */
export function toneIcon(tone: LiveTone): '✓' | '✗' | '⏳' {
  if (tone === 'success') return '✓';
  if (tone === 'error') return '✗';
  return '⏳';
}
