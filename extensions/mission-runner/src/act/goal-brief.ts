import type { BacklogItem } from '@ethosagent/types';
import { oneLine } from '../think/model-text';

/** Longest summary line kept per earlier item, and the longest outcome kept for the mission. */
const SUMMARY_MAX = 200;
const OUTCOME_MAX = 300;

/**
 * Shown to the goal exactly as written: the item continues earlier work, so the goal starts from the repository
 * as it is. Static text; the per-item parts (title, list, position) sit outside it.
 */
export const CONTINUE_EARLIER_WORK =
  "This item continues earlier work. Start from the repository as it is (it already contains the earlier items' work): inspect it first, verify the existing build and run still pass, and extend it. Do not recreate or replace existing files unless a step says so.";

/** One earlier item as one line: the title and the start of its brief (the brief states what the item delivers). */
function earlierLine(item: BacklogItem, n: number): string {
  const brief = oneLine(item.bodyMd, SUMMARY_MAX);
  return `${n}. ${oneLine(item.title, SUMMARY_MAX)}${brief === '' ? '' : `: ${brief}`}`;
}

export interface GoalBriefInput {
  /** The mission's title (the charter's) and, when known, its outcome. */
  missionTitle: string;
  outcome?: string;
  /** The item the goal is for, and the mission's backlog (read only: nothing here writes). */
  item: BacklogItem;
  backlog: readonly BacklogItem[];
}

/**
 * The goal text of a backlog item: a "Mission context" block, then the item's brief unchanged. Built from
 * the mission's own backlog, read only, per goal (never part of a system prompt, so the cached prefix is
 * untouched). A `plan` item is one of an ordered sequence (same version, by rank) and states its position;
 * the earlier items that are `done` are listed in order, and only then does the text claim there is earlier
 * work. An item with no done predecessor and no position is returned as its brief alone. Pinned by
 * `goal-brief.test.ts` and `bridge.test.ts` ("the goal text carries the mission context").
 */
export function buildGoalBrief(input: GoalBriefInput): string {
  const { item, backlog } = input;
  const live = backlog.filter((i) => i.state !== 'rejected' && i.state !== 'parked');
  const sequence =
    item.sourceKind === 'plan'
      ? live
          .filter((i) => i.sourceKind === 'plan' && i.versionId === item.versionId)
          .sort((a, b) => a.rank - b.rank)
      : null;
  const pool = sequence ?? live;
  const done = pool.filter((i) => i.state === 'done' && i.rank < item.rank && i.id !== item.id);
  done.sort((a, b) => a.rank - b.rank);
  const position = sequence === null ? -1 : sequence.findIndex((i) => i.id === item.id);
  if (done.length === 0 && position < 0) return item.bodyMd;

  const lines = ['## Mission context', `Mission: ${oneLine(input.missionTitle, SUMMARY_MAX)}`];
  if (input.outcome !== undefined && input.outcome !== '') {
    lines.push(`Outcome: ${oneLine(input.outcome, OUTCOME_MAX)}`);
  }
  if (sequence !== null && position >= 0) {
    lines.push(`Position: item ${position + 1} of ${sequence.length}`);
  }
  if (done.length > 0) {
    lines.push(
      '',
      'Done before this item, in order:',
      ...done.map((d, n) => earlierLine(d, n + 1)),
    );
    lines.push('', CONTINUE_EARLIER_WORK);
  }
  lines.push('', '## Item', item.bodyMd);
  return lines.join('\n');
}
