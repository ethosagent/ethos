import type {
  BacklogItem,
  BacklogState,
  Mission,
  MissionEvent,
  MissionState,
} from '@ethosagent/types';
import { landedGoals } from '../act/landed';
import { skippedByMission } from '../retry-item';
import { sha256 } from '../sha256';
import { type FeedCaps, type MissionFeedRow, missionFeedOf, type NowLine, nowLineOf } from './feed';
import {
  GOAL_PHASE_WORDS,
  type GoalPhase,
  goalPhaseOf,
  type ItemRole,
  itemRoleOf,
  type PhaseGoal,
  type PhaseGoalEvent,
} from './goal-phase';

// One mission's live view (plan B1): the "now" line, a row per backlog item with its goal's phase,
// and the mission-level feed, plus a digest that changes only when one of them does. Pure: the
// composition root (`MissionsRuntime.liveOf`, packages/wiring/src/compose-missions-live.ts) reads the
// ledger and the goal store and passes them in. Pinned by `__tests__/feed.test.ts` and
// packages/wiring/src/__tests__/compose-missions-live.test.ts.

/** Newest feed rows kept. */
export const LIVE_FEED_LIMIT = 100;
/** Most item rows kept (oldest dropped first is wrong for a now view, so the first N in rank order). */
export const LIVE_ITEMS_LIMIT = 200;

export interface MissionLiveItem {
  /** 1-based number in the work list, as the now line and the feed name it ("Item 2"). */
  n: number;
  id: string;
  title: string;
  versionId: string | null;
  state: BacklogState;
  role: ItemRole;
  goalId: string | null;
  phase: GoalPhase;
  /** `GOAL_PHASE_WORDS[phase]`: the web and the CLI print this word. */
  label: string;
  attempt?: number;
  reason?: string;
  ethosBug?: boolean;
}

export interface MissionLive {
  missionId: string;
  state: MissionState;
  now: NowLine;
  items: MissionLiveItem[];
  feed: MissionFeedRow[];
  /** sha256 of what is shown: a poller sends a frame only when it changes. */
  digest: string;
}

export interface MissionLiveInput {
  mission: Pick<Mission, 'id' | 'state'>;
  backlog: readonly BacklogItem[];
  events: readonly MissionEvent[];
  caps?: FeedCaps;
  /** The goal row and its newest structural event (`STRUCTURAL_GOAL_EVENTS`); nulls when unreadable. */
  goalOf: (goalId: string) => { goal: PhaseGoal | null; last: PhaseGoalEvent | null };
  /** True when the mission lands work (level 2+ with a git grant): a done item not yet merged reads `landing`. */
  lands?: boolean;
}

const WORK_STATES: ReadonlySet<BacklogState> = new Set([
  'adopted',
  'in_goal',
  'done',
  'failed',
  'parked',
]);

/** Items that are or were work: adopted and later, plus a rejected one that had a goal or that the mission skipped. */
function isWork(item: BacklogItem, events: readonly MissionEvent[]): boolean {
  if (WORK_STATES.has(item.state)) return true;
  return item.state === 'rejected' && (item.goalId !== null || skippedByMission(events, item.id));
}

export function missionLiveOf(input: MissionLiveInput): MissionLive {
  const { mission, events } = input;
  const work = input.backlog.filter((i) => isWork(i, events)).slice(0, LIVE_ITEMS_LIMIT);
  const landing = {
    lands: input.lands === true,
    landed: input.lands === true ? landedGoals(events) : new Set<string>(),
    backlog: input.backlog,
  };
  const items: MissionLiveItem[] = work.map((item, i) => {
    const read = item.goalId === null ? { goal: null, last: null } : input.goalOf(item.goalId);
    const p = goalPhaseOf(item, read.goal, read.last, events, landing);
    return {
      n: i + 1,
      id: item.id,
      title: item.title,
      versionId: item.versionId,
      state: item.state,
      role: itemRoleOf(item, events),
      goalId: item.goalId,
      phase: p.phase,
      label: GOAL_PHASE_WORDS[p.phase],
      ...(p.attempt === undefined ? {} : { attempt: p.attempt }),
      ...(p.reason === undefined ? {} : { reason: p.reason }),
      ...(p.ethosBug === true ? { ethosBug: true } : {}),
    };
  });
  const refs = new Map(items.map((i) => [i.id, { n: i.n, title: i.title }]));
  const feed = missionFeedOf({
    events,
    items: refs,
    ...(input.caps === undefined ? {} : { caps: input.caps }),
  }).slice(-LIVE_FEED_LIMIT);
  const now = nowLineOf(items, feed, mission.state);
  const digest = sha256(
    JSON.stringify({ state: mission.state, now, items, feed: feed.map((r) => r.id) }),
  );
  return { missionId: mission.id, state: mission.state, now, items, feed, digest };
}
