import type { BacklogItem, MissionEvent } from '@ethosagent/types';
import { payloadOf } from '../event-payload';
import { oneLine } from '../think/model-text';
import { isVersionVerifyItem } from '../think/version-plan';
import { CHECK_SETUP_RULE, checkSetupNote } from './check-setup';
import { diagnosesOf, GAP_MAX, GAPS_KEPT } from './diagnose';
import { redraftPreviousOf } from './redraft';

/** Longest summary line kept per earlier item, and the longest outcome kept for the mission. */
const SUMMARY_MAX = 200;
const OUTCOME_MAX = 300;

/**
 * Shown to the goal exactly as written: the item continues earlier work, so the goal starts from the repository
 * as it is. Static text; the per-item parts (title, list, position) sit outside it.
 */
export const CONTINUE_EARLIER_WORK =
  "This item continues earlier work. Start from the repository as it is (it already contains the earlier items' work): inspect it first, verify the existing build and run still pass, and extend it. Do not recreate or replace existing files unless a step says so.";

/**
 * Shown to a version's verify goal (`isVersionVerifyItem`) instead of `CONTINUE_EARLIER_WORK`: it proves the
 * integrated version, it does not build. Static text. A failure becomes fix items (`act/version-fix.ts`).
 */
export const VERIFY_ONLY =
  "This item is verification only: do not change product code. Start from the repository as it is on the default branch (it holds every earlier item's work), draft checks with at least one executable test check that prove the version is done, run them and report. A failing check is a finding for a later fix item, not something to fix here.";

/** One earlier item as one line: the title and the start of its brief (the brief states what the item delivers). */
function earlierLine(item: BacklogItem, n: number): string {
  const brief = oneLine(item.bodyMd, SUMMARY_MAX);
  return `${n}. ${oneLine(item.title, SUMMARY_MAX)}${brief === '' ? '' : `: ${brief}`}`;
}

/**
 * What a fresh goal is told after YOLO rejected the last goal's drafted checks (`checks_redraft`, the
 * `goal_redraft` decision `MissionGoalApprover` writes), keyed by the refusal code in its refId.
 */
export const REDRAFT_NOTES: Readonly<Record<string, string>> = {
  weak_spec:
    'The last checks had no strong check. Draft at least one strong check: a test or command check with baseline "fail_to_pass" and at least one test file in lockFiles (it must fail before your change and pass after it); or a test check with report "junit"; or a command check with a stdout matcher on output the goal itself specifies; or an http check with expectStatus.',
  no_draft:
    'The last goal drafted no checks: draft checks, with at least one executable test check.',
  lock_mismatch:
    'The last checks named a file the workspace does not have, so they could not be locked: draft checks only against files that exist, with at least one executable test check.',
};

/**
 * The redraft note for `item`: read from the NEWEST `decision` on any goal the item has had (its goals are the
 * `goal_created` events naming it; a decision names its goal in `payload.target`). Only when that decision is a
 * `goal_redraft` is a note returned, so a later decision (a lock, a review) clears it.
 */
export function redraftNoteOf(
  item: Pick<BacklogItem, 'id'>,
  events: readonly MissionEvent[],
): string | undefined {
  const goals = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'goal') continue;
    const p = payloadOf(e);
    if (p.code === 'goal_created' && p.item_id === item.id && typeof p.goal_id === 'string') {
      goals.add(p.goal_id);
    }
  }
  if (goals.size === 0) return undefined;
  const newest = events
    .filter((e) => e.kind === 'decision')
    .map((e) => ({ e, p: payloadOf(e) }))
    .filter(({ p }) => typeof p.target === 'string' && goals.has(p.target))
    .at(-1);
  if (newest === undefined || newest.p.tool !== 'goal_redraft') return undefined;
  // refId: `goal-redraft:<goalId>:<code>`.
  const code = newest.e.refId?.split(':').at(-1) ?? '';
  return REDRAFT_NOTES[code] ?? REDRAFT_NOTES.weak_spec;
}

/**
 * The "## Checks" note after the item's checks failed in their own setup: its NEWEST diagnosis is a
 * `CHECK_SETUP_RULE` `retry` (`classifyFailure`, or `supersedeSetupFixes` on an older diagnosis), so the fresh goal
 * drafts checks that need no root. Verify items get it too (they get no "## Previous attempt"). Pinned by
 * `check-setup.test.ts`.
 */
function setupNoteOf(item: Pick<BacklogItem, 'id'>, events: readonly MissionEvent[]) {
  const d = diagnosesOf(events, item.id).at(-1);
  if (d === undefined || d.rule !== CHECK_SETUP_RULE || d.action !== 'retry') return undefined;
  return checkSetupNote(d.evidence_excerpt);
}

/**
 * The note for an item sent back to `adopted` after its goal was cut at its cost cap (`settleBudgetStops` writes
 * that `goal_ended` with `budget_stop: true`, the last verdict's `gaps` and the `attempt` count). Only when no
 * diagnosis of the item is newer than that end. Gaps are listed as `previousAttemptOf` lists a diagnosis's; without
 * any, it says only that the goal was stopped at its cap before a verdict. Pinned by `budget-stop.test.ts`.
 */
function budgetStopNoteOf(
  item: Pick<BacklogItem, 'id'>,
  events: readonly MissionEvent[],
): string | undefined {
  let at = -1;
  events.forEach((e, i) => {
    if (e.kind !== 'goal') return;
    const p = payloadOf(e);
    if (p.code === 'goal_ended' && p.item_id === item.id && p.budget_stop === true) at = i;
  });
  if (at < 0) return undefined;
  const newer = events
    .slice(at + 1)
    .some((e) => e.kind === 'item_diagnosed' && payloadOf(e).item_id === item.id);
  if (newer) return undefined;
  const p = payloadOf(events[at] as MissionEvent);
  const during = typeof p.attempt === 'number' ? ` during attempt ${p.attempt}` : '';
  const gaps = (Array.isArray(p.gaps) ? p.gaps : [])
    .filter((g): g is string => typeof g === 'string')
    .map((g) => oneLine(g, GAP_MAX))
    .slice(0, GAPS_KEPT);
  if (gaps.length === 0) {
    return `The previous goal was stopped at its cost cap${during} before it reached a verdict. Work efficiently: keep the change small and verify early.`;
  }
  return [
    `The previous goal was cut at its cost cap${during}. Work efficiently: keep the change small and verify early. Its last verdict found failing checks (check id: what the verifier found):`,
    ...gaps.map((g) => `- ${g}`),
  ].join('\n');
}

/**
 * The "## Previous attempt" line for `item` (plan D1): from its NEWEST `item_diagnosed` when that one sent the
 * item back to work (`retry`): "Previous attempt failed because <summary>. Do: <fix>. Evidence: <excerpt>", then the
 * verdict's failing checks it stored (`gaps`, `<check id>: <gap>`), one per line, as the verifier wrote them.
 */
export function previousAttemptOf(
  item: Pick<BacklogItem, 'id'>,
  events: readonly MissionEvent[],
): string | undefined {
  const stopped = budgetStopNoteOf(item, events);
  if (stopped !== undefined) return stopped;
  const d = diagnosesOf(events, item.id).at(-1);
  if (d === undefined || d.action !== 'retry') return undefined;
  const fix = d.fix === undefined ? '' : ` Do: ${oneLine(d.fix, OUTCOME_MAX)}.`;
  const line = `Previous attempt failed because ${oneLine(d.summary, OUTCOME_MAX)}.${fix} Evidence: ${d.evidence_excerpt}`;
  const gaps = d.gaps ?? [];
  if (gaps.length === 0) return line;
  return [
    line,
    'Failing checks (check id: what the verifier found):',
    ...gaps.map((g) => `- ${g}`),
  ].join('\n');
}

export interface GoalBriefInput {
  /** The mission's title (the charter's) and, when known, its outcome. */
  missionTitle: string;
  outcome?: string;
  /** The item the goal is for, and the mission's backlog (read only: nothing here writes). */
  item: BacklogItem;
  backlog: readonly BacklogItem[];
  /** The mission's events, oldest first (read only): the source of the redraft note (`redraftNoteOf`). */
  events?: readonly MissionEvent[];
}

/**
 * The goal text of a backlog item: a "Mission context" block, then the item's brief unchanged. Built from
 * the mission's own backlog, read only, per goal (never part of a system prompt, so the cached prefix is
 * untouched). A `plan` item is one of an ordered sequence (same version, by rank) and states its position;
 * the earlier items that are `done` are listed in order, and only then does the text claim there is earlier
 * work. An item with no done predecessor and no position is returned as its brief alone. After YOLO rejected the
 * item's last drafted checks, a "## Checks" note (`redraftNoteOf`) says what the fresh draft must fix. Pinned by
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
  const redraft =
    input.events === undefined
      ? undefined
      : (redraftNoteOf(item, input.events) ?? setupNoteOf(item, input.events));
  // A verify goal is told to verify, never to fix what its last run found (the fix items do that).
  // After a YOLO redraft of a goal that drafted no checks, the line says what was refused (`redraftPreviousOf`).
  const previous =
    input.events === undefined || isVersionVerifyItem(item)
      ? undefined
      : (redraftPreviousOf(item, input.events) ?? previousAttemptOf(item, input.events));
  const checks = [
    ...(previous === undefined ? [] : ['## Previous attempt', previous, '']),
    ...(redraft === undefined ? [] : ['## Checks', redraft, '']),
  ];
  if (done.length === 0 && position < 0) {
    return checks.length === 0 ? item.bodyMd : [...checks, '## Item', item.bodyMd].join('\n');
  }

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
  }
  if (isVersionVerifyItem(item)) lines.push('', VERIFY_ONLY);
  else if (done.length > 0) lines.push('', CONTINUE_EARLIER_WORK);
  lines.push('', ...checks, '## Item', item.bodyMd);
  return lines.join('\n');
}
