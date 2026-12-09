import type { BacklogItem, Goal, GoalEvent, GoalEventType, MissionEvent } from '@ethosagent/types';
import { budgetStopReason } from '../act/budget-stop';
import { diagnosesOf } from '../act/diagnose';
import { ciFixInFlight, landableCommit } from '../act/landed';
import { lastRedraftOf, redraftWhy } from '../act/redraft';
import { clipLine, payloadOf, str } from '../event-payload';
import { ETHOS_BUG_PARK, retryCounts, skippedByMission } from '../retry-item';
import { isVersionVerifyItem } from '../think/version-plan';

// Where one backlog item's goal is right now, for the mission page's "Work" rows and the CLI's
// `missions watch` (plan B1). Pure: the caller reads the goal row and its newest structural event
// (`GoalStore.latestEventOf`, the `STRUCTURAL_GOAL_EVENTS` below) and the mission's own events.
// Goal tool calls, turn text and plan steps are deliberately NOT read: the mission page shows the
// goal's phase and links to the goal page for the rest. Pinned by `__tests__/goal-phase.test.ts`.

/** Every phase, in the order a goal usually moves through them. */
export const GOAL_PHASES = [
  'not_started',
  'planning',
  'awaiting_checks',
  'running',
  'verifying',
  'in_review',
  'retrying',
  'diagnosing',
  'landing',
  'done',
  'failed',
  'blocked',
  'skipped',
] as const;
export type GoalPhase = (typeof GOAL_PHASES)[number];

/** The word a person reads for each phase: the web row and the CLI row print the same one. */
export const GOAL_PHASE_WORDS: Readonly<Record<GoalPhase, string>> = {
  not_started: 'Not started',
  planning: 'Planning',
  awaiting_checks: 'Waiting for checks',
  running: 'Running',
  verifying: 'Verifying',
  in_review: 'In review',
  retrying: 'Retrying',
  diagnosing: 'Diagnosing',
  landing: 'Landing',
  done: 'Done',
  failed: 'Failed',
  blocked: 'Blocked',
  skipped: 'Skipped',
};

/** Phases in which the mission is working on the item now: the first such item is the "now" line. */
export const ACTIVE_PHASES: ReadonlySet<GoalPhase> = new Set([
  'planning',
  'awaiting_checks',
  'running',
  'verifying',
  'in_review',
  'retrying',
  'diagnosing',
  'landing',
]);

/** The goal events that move a phase; `latestEventOf(goalId, STRUCTURAL_GOAL_EVENTS)` reads the newest. */
export const STRUCTURAL_GOAL_EVENTS: readonly GoalEventType[] = [
  'plan_start',
  // The plan turn is over once its checks are drafted; between `checks_locked` and the first
  // `attempt_start` the goal is starting its attempt, not planning.
  'checks_drafted',
  'checks_locked',
  'attempt_start',
  'verify_start',
  'review_requested',
  'review_started',
];

/** What an item is in its version: plan work, the version's verify item (plan C1) or a fix item (plan C2). */
export type ItemRole = 'work' | 'verify' | 'fix';

export interface ItemPhase {
  phase: GoalPhase;
  /** The attempt the goal is on, when its newest structural event names one. */
  attempt?: number;
  /** Why, in one short line: a failure, a park, a skip. */
  reason?: string;
  /** The mission diagnosed the failure as a suspected Ethos bug and parked the item (plan D1). */
  ethosBug?: boolean;
}

export type PhaseItem = Pick<BacklogItem, 'id' | 'state' | 'goalId' | 'sourceKind'>;
export type PhaseGoal = Pick<Goal, 'status'> &
  Partial<Pick<Goal, 'errorText' | 'verificationLevel' | 'verifiedSha'>>;

/**
 * What a done item's `landing` phase reads: whether the mission lands work at all (level 2+ with a git grant),
 * the goals whose commit the lander saw on the default branch (`landedGoals`) and the backlog (a CI fix in flight).
 */
export interface PhaseLanding {
  lands: boolean;
  landed: ReadonlySet<string>;
  backlog: readonly Pick<BacklogItem, 'id' | 'state'>[];
}
export type PhaseGoalEvent = Pick<GoalEvent, 'eventType' | 'payload'>;

const REASON_MAX = 160;

const clip = (text: string): string => clipLine(text, REASON_MAX);

/** The item's role: the verify item by its id (`isVersionVerifyItem`), a fix item by its `backlog_item` event (`role: version_fix`). */
export function itemRoleOf(item: PhaseItem, events: readonly MissionEvent[]): ItemRole {
  if (isVersionVerifyItem(item)) return 'verify';
  const fix = events.some(
    (e) => e.kind === 'backlog_item' && e.refId === item.id && payloadOf(e).role === 'version_fix',
  );
  return fix ? 'fix' : 'work';
}

/** The reason on the item's newest `decision` event (a park, a skip or an owner reject). */
function lastDecisionReason(events: readonly MissionEvent[], itemId: string): string | undefined {
  const last = events.filter((e) => e.kind === 'decision' && e.refId === itemId).at(-1);
  if (last === undefined) return undefined;
  const p = payloadOf(last);
  return str(p.reason) ?? str(p.reasoning);
}

/**
 * Why a parked item is parked: the newest of its park-like decisions (an adoption is not one) and its goal ends
 * that parked it (`goal_ended` with `item_state: parked`: the goal's `why`, else its error, else how it ended).
 * Live: a redraft's cancel parked an item whose row read its adoption text ("auto-adopted: in grant, in budget").
 */
function parkReasonOf(events: readonly MissionEvent[], itemId: string): string | undefined {
  let reason: string | undefined;
  for (const e of events) {
    const p = e.kind === 'decision' || e.kind === 'goal' ? payloadOf(e) : undefined;
    if (p === undefined) continue;
    if (e.kind === 'decision' && e.refId === itemId && p.decision !== 'adopt') {
      reason = str(p.reason) ?? str(p.reasoning) ?? reason;
    } else if (p.code === 'goal_ended' && p.item_id === itemId && p.item_state === 'parked') {
      reason = str(p.why) ?? str(p.error) ?? `its goal was ${str(p.status) ?? 'ended'}`;
    }
  }
  return reason;
}

/** The diagnosis of the item's current goal, if the mission wrote one. */
function diagnosisOf(item: PhaseItem, events: readonly MissionEvent[]) {
  return diagnosesOf(events, item.id)
    .filter((d) => item.goalId === null || d.goal_id === item.goalId)
    .at(-1);
}

function attemptOf(last: PhaseGoalEvent | null): number | undefined {
  const n = last?.payload.attemptN;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined;
}

const withReason = (phase: ItemPhase, reason: string | undefined): ItemPhase =>
  reason === undefined ? phase : { ...phase, reason: clip(reason) };

/** A goal that is running: its status, refined by its newest structural event. */
function runningPhase(goal: PhaseGoal, last: PhaseGoalEvent | null): ItemPhase {
  const attempt = attemptOf(last);
  const at = (phase: GoalPhase): ItemPhase =>
    attempt === undefined ? { phase } : { phase, attempt };
  switch (goal.status) {
    case 'planning':
      return { phase: 'planning' };
    case 'awaiting_approval':
      return withReason({ phase: 'awaiting_checks' }, 'its checks wait to be locked');
    case 'judging':
      return at('verifying');
    case 'retrying':
      return at('retrying');
    case 'needs_review':
      return withReason(at('in_review'), 'the result waits for a review');
    case 'needs_clarification':
      return withReason({ phase: 'blocked' }, 'the goal asked a question');
    case 'interrupted':
      // A cost-cap stop is not undone by a restart: the budget decides (`budget-stop.ts`).
      return withReason(
        { phase: 'blocked' },
        budgetStopReason(goal.errorText) ?? 'the goal was interrupted; it resumes on restart',
      );
    case 'completed':
      // A completed goal whose item is still `in_goal` waits for the mission to land it.
      return { phase: 'landing' };
    case 'failed':
    case 'exhausted':
    case 'cancelled': {
      // A goal failed at its cost cap leaves its item waiting for budget, not failed (`budget-stop.ts`).
      const capped = goal.status === 'failed' ? budgetStopReason(goal.errorText) : undefined;
      return capped !== undefined
        ? withReason({ phase: 'blocked' }, capped)
        : withReason({ phase: 'failed' }, goal.errorText ?? `the goal ${goal.status}`);
    }
    default:
      break;
  }
  switch (last?.eventType) {
    case 'plan_start':
      return { phase: 'planning' };
    case 'checks_drafted':
      return { phase: 'awaiting_checks' };
    case 'checks_locked':
      return { phase: 'running' };
    case 'verify_start':
      return at('verifying');
    case 'review_requested':
    case 'review_started':
      return at('in_review');
    default:
      return at('running');
  }
}

/**
 * The phase of one backlog item, from the item's state, its goal row (`null` when there is none or it
 * cannot be read), the goal's newest structural event and the mission's events. A failed item whose
 * current goal has no `item_diagnosed` yet reads `diagnosing`; an item the mission parked as an Ethos bug
 * reads `blocked` with `ethosBug`; an item the mission skipped (`skippedByMission`) reads `skipped`. A done plan
 * item whose checked commit the lander has not put on the default branch (`landing`, no `commit_landed` marker)
 * reads `landing`, "CI failed, fixing" while a CI fix item for it runs.
 */
export function goalPhaseOf(
  item: PhaseItem,
  goal: PhaseGoal | null,
  last: PhaseGoalEvent | null,
  events: readonly MissionEvent[],
  landing?: PhaseLanding,
): ItemPhase {
  switch (item.state) {
    case 'done': {
      // A done plan item whose checked commit is not on the default branch yet is still landing, not done.
      const unlanded =
        landing?.lands === true &&
        item.sourceKind === 'plan' &&
        item.goalId !== null &&
        landableCommit(goal?.verificationLevel, goal?.verifiedSha) &&
        !landing.landed.has(item.goalId);
      if (!unlanded) return { phase: 'done' };
      return withReason(
        { phase: 'landing' },
        ciFixInFlight(events, landing.backlog, item.id)
          ? 'CI failed, fixing'
          : 'waiting to be merged into the main branch',
      );
    }
    case 'rejected':
      return withReason(
        { phase: 'skipped' },
        lastDecisionReason(events, item.id) ??
          (skippedByMission(events, item.id) ? 'the mission skipped it' : 'rejected'),
      );
    case 'parked': {
      const lastDecision = events
        .filter((e) => e.kind === 'decision' && e.refId === item.id)
        .at(-1);
      const bug =
        lastDecision !== undefined && payloadOf(lastDecision).tool === ETHOS_BUG_PARK
          ? true
          : diagnosisOf(item, events)?.ethos_bug === true;
      const reason = bug
        ? `suspected Ethos bug: ${diagnosisOf(item, events)?.summary ?? lastDecisionReason(events, item.id) ?? 'parked'}`
        : (parkReasonOf(events, item.id) ?? 'parked');
      return withReason({ phase: 'blocked', ...(bug ? { ethosBug: true } : {}) }, reason);
    }
    case 'failed': {
      const d = diagnosisOf(item, events);
      if (d === undefined) {
        return withReason({ phase: 'diagnosing' }, 'finding out why the goal failed');
      }
      if (d.ethos_bug) {
        return withReason(
          { phase: 'blocked', ethosBug: true },
          `suspected Ethos bug: ${d.summary}`,
        );
      }
      return withReason(
        { phase: 'failed' },
        d.fix === undefined ? d.summary : `${d.summary}; ${d.fix}`,
      );
    }
    case 'adopted': {
      // Back from a YOLO redraft: say why planning failed and that a fresh goal follows.
      const redraft = lastRedraftOf(item, events);
      if (redraft !== undefined) {
        return withReason(
          { phase: 'retrying' },
          `${redraftWhy(redraft.code, redraft.refused)}; retrying with a fresh goal`,
        );
      }
      const retries = retryCounts(events, item.id).total;
      return retries > 0
        ? withReason({ phase: 'retrying' }, `retry ${retries}: waiting for its next goal`)
        : { phase: 'not_started' };
    }
    case 'in_goal':
      if (goal === null) return withReason({ phase: 'not_started' }, 'its goal is starting');
      return runningPhase(goal, last);
    default:
      return { phase: 'not_started' };
  }
}
