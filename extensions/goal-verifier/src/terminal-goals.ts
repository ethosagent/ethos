import type { GoalStatus } from '@ethosagent/types';

const TERMINAL: ReadonlySet<GoalStatus> = new Set([
  'completed',
  'exhausted',
  'failed',
  'cancelled',
]);

/**
 * Goals whose evidence may be pruned: finished ones. A goal in review, approval or any run state is not.
 * The one definition behind `ethos goals evidence prune` and the web `goals.evidence.prune`; pinned by
 * __tests__/terminal-goals.test.ts. Which rows and blobs then go is `EvidenceStore.prune`.
 */
export function terminalGoals<G extends { status: GoalStatus }>(goals: readonly G[]): G[] {
  return goals.filter((g) => TERMINAL.has(g.status));
}
