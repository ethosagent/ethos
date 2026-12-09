import type { MissionEvent, MissionState } from '@ethosagent/types';
import { clipLine, payloadOf, str } from '../event-payload';
import { ACTIVE_PHASES, GOAL_PHASE_WORDS, type GoalPhase } from './goal-phase';

// The mission-level feed and the "now" line (plan B1): what the mission page and `ethos missions
// watch` show while a mission runs. Only mission-level events: an item's goal starting or ending, a
// decision, a push, merge or CI note, a block and its clearing, version moves, a diagnosis, a skip, and
// spend folded into one line per milestone (50 / 80 / 100 % of the cap). Goal tool calls, turn text
// and plan steps never enter it (the goal page has them). Every row carries a server-side `sentence`
// so the web and the CLI print the same words. Pinned by `__tests__/feed.test.ts`.

/** The filter a feed row belongs to (the web's chips: All / Decisions / Landing / Blocked / Budget). */
export type FeedCategory = 'work' | 'decision' | 'landing' | 'blocked' | 'budget' | 'version';
export type FeedTone = 'neutral' | 'success' | 'warning' | 'error';

export interface MissionFeedRow {
  /** The event id; a budget milestone is `<event id>:budget:<percent>`. */
  id: string;
  at: string;
  category: FeedCategory;
  tone: FeedTone;
  sentence: string;
  itemId?: string;
  goalId?: string;
}

/** The item facts a sentence names: its number in the work list and its title. */
export interface FeedItemRef {
  n: number;
  title: string;
}

/** The mission's spend caps (`MissionBudgetCaps`): `totalUsd` folds over all time, else `dayUsd` per UTC day. */
export interface FeedCaps {
  dayUsd: number;
  totalUsd?: number;
}

export interface FeedInput {
  events: readonly MissionEvent[];
  items: ReadonlyMap<string, FeedItemRef>;
  caps?: FeedCaps;
}

/** The spend milestones, in percent of the cap. */
export const BUDGET_MILESTONES = [50, 80, 100] as const;

const SENTENCE_MAX = 240;

const clip = (text: string, max = SENTENCE_MAX): string => clipLine(text, max);

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const usd = (n: number): string => `$${n.toFixed(2)}`;

/** "Item 2 'Auth API'" when the item is in the work list, else its title or id in quotes. */
function itemName(items: FeedInput['items'], itemId: string | undefined, title?: string): string {
  const ref = itemId === undefined ? undefined : items.get(itemId);
  if (ref !== undefined) return `Item ${ref.n} '${ref.title}'`;
  return `'${title ?? itemId ?? 'an item'}'`;
}

/** Who made a decision, in the words the owner reads. */
function who(actor: string): string {
  if (actor === 'mission:auto' || actor.startsWith('mission:')) return 'The mission';
  if (actor === 'cli' || actor === 'web:admin' || actor.startsWith('owner:')) return 'You';
  return 'Ethos';
}

type Row = Omit<MissionFeedRow, 'id' | 'at'>;

function goalRow(p: Record<string, unknown>, items: FeedInput['items']): Row | null {
  const itemId = str(p.item_id);
  const goalId = str(p.goal_id);
  const ids = { ...(itemId ? { itemId } : {}), ...(goalId ? { goalId } : {}) };
  const name = itemName(items, itemId, str(p.title));
  if (p.code === 'goal_created') {
    return {
      category: 'work',
      tone: 'neutral',
      sentence: `${name} started: goal ${goalId ?? '?'}.`,
      ...ids,
    };
  }
  if (p.code === 'goal_budget_stopped') {
    // The words were written with the event (`settleBudgetStops`): what bound, what was spent, what happens next.
    return {
      category: 'budget',
      tone: 'warning',
      sentence: clip(
        `${str(p.sentence) ?? 'A goal stopped at its cost cap.'} ${str(p.fix) ?? ''}`.trim(),
        480,
      ),
      ...ids,
    };
  }
  if (p.code === 'goal_ended') {
    const status = str(p.status) ?? 'ended';
    const state = str(p.item_state);
    const tone: FeedTone =
      status === 'completed' ? 'success' : state === 'failed' ? 'error' : 'neutral';
    const error = str(p.error);
    // A YOLO redraft's end says why planning failed and what happens next (`createOnGoalEnded`, act/redraft.ts).
    const why = str(p.why);
    if (why !== undefined) {
      return { category: 'work', tone: 'warning', sentence: clip(`${name}: ${why}.`), ...ids };
    }
    return {
      category: 'work',
      tone,
      sentence: `${name}: its goal ended ${status}${state ? `, the item is ${state}` : ''}.${error ? ` ${clip(error, 120)}` : ''}`,
      ...ids,
    };
  }
  return null;
}

function decisionRow(e: MissionEvent, p: Record<string, unknown>, items: FeedInput['items']): Row {
  const by = who(e.actor);
  const yolo =
    p.via === 'mission_yolo' && str(p.policy) !== undefined ? ` (YOLO rule ${p.policy})` : '';
  const itemId = str(p.item_id) ?? (e.refId !== null && items.has(e.refId) ? e.refId : undefined);
  const ids = itemId === undefined ? {} : { itemId };
  const reasoning = str(p.reasoning);
  if (reasoning !== undefined) {
    const waived =
      Array.isArray(p.waived) && p.waived.length > 0 ? ` Waived: ${p.waived.join(', ')}.` : '';
    return {
      category: 'decision',
      tone: 'neutral',
      sentence: clip(`${by}${yolo}: ${reasoning}.${waived}`),
      ...ids,
    };
  }
  const decision = str(p.decision);
  if (decision !== undefined) {
    const reason = str(p.reason);
    const tone: FeedTone = decision === 'park' || decision === 'reject' ? 'warning' : 'neutral';
    return {
      category: 'decision',
      tone,
      sentence: clip(
        `${by} decided ${decision} on ${itemName(items, itemId, str(p.title))}${yolo}${reason ? `: ${reason}` : ''}.`,
      ),
      ...ids,
    };
  }
  return {
    category: 'decision',
    tone: 'neutral',
    sentence: `${by} decided: ${str(p.code) ?? 'a choice'}${yolo}.`,
    ...ids,
  };
}

function actionRow(p: Record<string, unknown>): Row | null {
  const phase = str(p.phase);
  if (phase === undefined || phase === 'intent') return null;
  const title = str(p.title) ?? `${str(p.class) ?? 'action'} ${str(p.target) ?? ''}`;
  const tone: FeedTone =
    phase === 'done'
      ? 'success'
      : phase === 'failed' || phase === 'undo_failed'
        ? 'error'
        : 'neutral';
  const verb: Record<string, string> = {
    done: 'Done',
    failed: 'Failed',
    unresolved: 'Unclear outcome',
    undone: 'Undone',
    undo_failed: 'Undo failed',
  };
  return { category: 'landing', tone, sentence: clip(`${verb[phase] ?? phase}: ${title}.`) };
}

function blockedRow(p: Record<string, unknown>): Row {
  if (p.cleared === true) {
    return {
      category: 'blocked',
      tone: 'success',
      sentence: `Unblocked: ${str(p.code) ?? 'a reason'} is gone.`,
    };
  }
  const tone: FeedTone = p.code === 'ethos_bug_suspected' ? 'error' : 'warning';
  return {
    category: 'blocked',
    tone,
    sentence: clip(
      `${str(p.sentence) ?? `Blocked: ${str(p.code) ?? 'unknown'}.`} ${str(p.fix) ?? ''}`,
    ),
  };
}

function versionRow(e: MissionEvent, p: Record<string, unknown>): Row {
  const v = str(p.version_id) ?? e.refId ?? 'a version';
  if (e.kind === 'version_scoped') {
    return { category: 'version', tone: 'neutral', sentence: `Version ${v} scoped.` };
  }
  if (e.kind === 'version_locked') {
    return { category: 'version', tone: 'neutral', sentence: `Version ${v} locked.` };
  }
  const skipped = Array.isArray(p.skipped) ? p.skipped.length : 0;
  return {
    category: 'version',
    tone: 'success',
    sentence: `Version ${v} achieved (${str(p.level) ?? 'level unknown'})${skipped > 0 ? `, ${skipped} skipped item${skipped === 1 ? '' : 's'}` : ''}.`,
  };
}

function diagnosedRow(p: Record<string, unknown>, items: FeedInput['items']): Row {
  const itemId = str(p.item_id);
  const goalId = str(p.goal_id);
  const bug = p.ethos_bug === true;
  const fix = str(p.fix);
  return {
    category: bug ? 'blocked' : 'work',
    tone: bug ? 'error' : 'warning',
    sentence: clip(
      `${itemName(items, itemId)} diagnosed: ${str(p.summary) ?? str(p.cause) ?? 'unknown cause'}${bug && p.action !== 'retry' ? ' Suspected Ethos bug, parked.' : `${bug ? ' Suspected Ethos bug' : ''}${fix ? `; next: ${fix}` : ''}`}.`,
    ),
    ...(itemId ? { itemId } : {}),
    ...(goalId ? { goalId } : {}),
  };
}

/** fyi codes the feed keeps: a skip (loud) and the landing notes. Budget fyis are folded separately. */
function fyiRow(p: Record<string, unknown>, items: FeedInput['items']): Row | null {
  const code = str(p.code);
  if (code === undefined) return null;
  const title = str(p.title) ?? code;
  if (code === 'item_skipped' || code === 'item_stopped') {
    const itemId = str(p.backlog_item_id);
    const goalId = str(p.goal_id);
    const stopped = code === 'item_stopped';
    return {
      category: 'blocked',
      tone: stopped ? 'error' : 'warning',
      sentence: clip(
        stopped
          ? `${title}. Why: ${str(p.reason) ?? 'its retries ran out'}.`
          : `${itemName(items, itemId)} skipped: ${str(p.reason) ?? title}.`,
      ),
      ...(itemId ? { itemId } : {}),
      ...(goalId ? { goalId } : {}),
    };
  }
  if (code === 'redraft_requeued') {
    const itemId = str(p.backlog_item_id);
    return {
      category: 'work',
      tone: 'warning',
      sentence: clip(`${itemName(items, itemId)}: ${title}.`),
      ...(itemId ? { itemId } : {}),
    };
  }
  if (code === 'plan_attempt') {
    const v = str(p.version_id) ?? 'the version';
    return {
      category: 'work',
      tone: 'warning',
      sentence: clip(
        `The plan for ${v} was rejected: ${str(p.reason) ?? 'the answer could not be used'}.`,
      ),
    };
  }
  if (code === 'budget_refused') {
    return { category: 'budget', tone: 'warning', sentence: clip(`Spend refused: ${title}.`) };
  }
  if (code === 'workspace_leftovers_moved') {
    // Written by MissionWorkspaceMounts.strandLeftovers (packages/wiring/src/mission-workspace-folder.ts).
    const goalId = str(p.goal_id);
    return {
      category: 'work',
      tone: 'neutral',
      sentence: clip(`The mission ${title}.`),
      ...(goalId ? { goalId } : {}),
    };
  }
  if (code.startsWith('land_') || code.startsWith('canary_') || code.startsWith('rollback')) {
    return {
      category: 'landing',
      tone:
        code === 'canary_healthy'
          ? 'success'
          : code === 'land_ci_repair_exhausted'
            ? 'error'
            : 'warning',
      sentence: clip(`${title}.`),
    };
  }
  return null;
}

/** A CI note: an `event` wake whose ref is `git:<kind>:<sha>` (`ethos missions event`). */
function wakeRow(p: Record<string, unknown>): Row | null {
  const ref = str(p.eventRef);
  if (ref === undefined || !ref.startsWith('git:')) return null;
  const [, kind, sha] = ref.split(':');
  return {
    category: 'landing',
    tone: kind === 'ci_failed' ? 'error' : 'neutral',
    sentence: `CI: ${(kind ?? 'event').replaceAll('_', ' ')} on ${(sha ?? '').slice(0, 12)}.`,
  };
}

/** The spend milestones crossed, one row each, folded per bucket (all time with `totalUsd`, else per UTC day). */
function budgetRows(events: readonly MissionEvent[], caps: FeedCaps | undefined): MissionFeedRow[] {
  if (caps === undefined) return [];
  const total = caps.totalUsd !== undefined && caps.totalUsd > 0;
  const cap = total ? (caps.totalUsd ?? 0) : caps.dayUsd;
  if (!(cap > 0)) return [];
  const spent = new Map<string, number>();
  const passed = new Map<string, number>();
  const out: MissionFeedRow[] = [];
  for (const e of events) {
    if (e.kind !== 'fyi') continue;
    const p = payloadOf(e);
    if (p.code !== 'budget_spent' && p.code !== 'budget_overspent') continue;
    const bucket = total ? 'total' : e.at.slice(0, 10);
    const now = (spent.get(bucket) ?? 0) + num(p.spentUsd);
    spent.set(bucket, now);
    const pct = (now / cap) * 100;
    const reached = BUDGET_MILESTONES.filter((m) => pct >= m).at(-1);
    if (reached === undefined || reached <= (passed.get(bucket) ?? 0)) continue;
    passed.set(bucket, reached);
    out.push({
      id: `${e.id}:budget:${reached}`,
      at: e.at,
      category: 'budget',
      tone: reached >= 100 ? 'error' : reached >= 80 ? 'warning' : 'neutral',
      sentence: `Spend reached ${reached}% of the ${total ? 'total' : `daily (${bucket})`} cap: ${usd(now)} of ${usd(cap)}.`,
    });
  }
  return out;
}

/** The mission-level feed, oldest first. Kinds not listed in the module comment are dropped. */
export function missionFeedOf(input: FeedInput): MissionFeedRow[] {
  const { events, items } = input;
  const rows: MissionFeedRow[] = [];
  for (const e of events) {
    const p = payloadOf(e);
    let row: Row | null = null;
    switch (e.kind) {
      case 'goal':
        row = goalRow(p, items);
        break;
      case 'decision':
        row = decisionRow(e, p, items);
        break;
      case 'action':
        row = actionRow(p);
        break;
      case 'blocked':
        row = blockedRow(p);
        break;
      case 'version_scoped':
      case 'version_locked':
      case 'version_achieved':
        row = versionRow(e, p);
        break;
      case 'item_diagnosed':
        row = diagnosedRow(p, items);
        break;
      case 'fyi':
        row = fyiRow(p, items);
        break;
      case 'wakeup':
        row = wakeRow(p);
        break;
      default:
        row = null;
    }
    if (row !== null) rows.push({ id: e.id, at: e.at, ...row });
  }
  const budget = budgetRows(events, input.caps);
  if (budget.length === 0) return rows;
  return [...rows, ...budget].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** One item row as the now line reads it. */
export interface NowItem {
  n: number;
  title: string;
  phase: GoalPhase;
  attempt?: number;
  reason?: string;
  ethosBug?: boolean;
}

export interface NowLine {
  sentence: string;
  tone: FeedTone;
  /** The phase of the item the line names, when it names one. */
  phase?: GoalPhase;
}

/** The sentence for an item row: "Item 2 'Auth API': running, attempt 2 (reason)". */
export function itemSentence(i: NowItem): string {
  const word = GOAL_PHASE_WORDS[i.phase].toLowerCase();
  const attempt = i.attempt === undefined ? '' : `, attempt ${i.attempt}`;
  const reason = i.reason === undefined ? '' : ` (${i.reason})`;
  return `Item ${i.n} '${i.title}': ${word}${attempt}${reason}`;
}

const STATE_SENTENCE: Readonly<Record<MissionState, string>> = {
  draft: 'The mission is a draft; nothing runs until it is activated.',
  active: 'The mission is active; nothing is running right now.',
  paused: 'The mission is paused.',
  stopped: 'The mission is stopped.',
  ended: 'The mission has ended.',
};

/**
 * What is happening now, in one line: an item parked as a suspected Ethos bug first (loud), then the
 * first item in an active phase, else the newest feed sentence, else the mission's state.
 */
export function nowLineOf(
  items: readonly NowItem[],
  feed: readonly MissionFeedRow[],
  state: MissionState,
): NowLine {
  const bug = items.find((i) => i.ethosBug === true);
  if (bug !== undefined) return { sentence: itemSentence(bug), tone: 'error', phase: bug.phase };
  const active = items.find((i) => ACTIVE_PHASES.has(i.phase));
  if (active !== undefined && (state === 'active' || state === 'paused')) {
    return {
      sentence: itemSentence(active),
      tone: active.phase === 'diagnosing' ? 'warning' : 'neutral',
      phase: active.phase,
    };
  }
  const newest = feed.at(-1);
  if (newest !== undefined && state === 'active') {
    return { sentence: newest.sentence, tone: newest.tone };
  }
  return { sentence: STATE_SENTENCE[state], tone: 'neutral' };
}
