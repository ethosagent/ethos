import type {
  BacklogItem,
  Mission,
  MissionBudgetCaps,
  MissionCallEffect,
  MissionCharter,
  MissionEvent,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { currentVersion } from '../current-version';
import { payloadOf } from '../event-payload';
import { grantCovers } from './grant-gate';

/**
 * The three conditions of plan D4 under which a mission adopts a brief option without a person.
 * Pure over what it is given (the store reads are `Pick`ed), so each refusal has one named code,
 * pinned by `bridge.test.ts` ("adopt only when D4's three conditions hold": one failing case each).
 */
export type AdoptVerdict = { ok: true } | { ok: false; code: AdoptRefusal; detail: string };

export type AdoptRefusal =
  | 'out_of_grant'
  | 'budget_estimate_invalid'
  | 'budget_one_off_cap'
  | 'budget_day_cap'
  | 'budget_total_cap'
  | 'budget_global_day_cap'
  | 'budget_no_global_ceiling'
  | 'scope_locked'
  | 'no_recommended_option';

const EPSILON = 1e-9;

const TARGET_TOKENS: ReadonlyArray<{
  re: RegExp;
  of: (m: RegExpMatchArray) => MissionCallEffect;
}> = [
  {
    re: /\bgithub:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g,
    of: (m) => ({ class: 'pr_open', target: `github:${m[1]}` }),
  },
  {
    re: /\bhttps:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g,
    of: (m) => ({ class: 'pr_open', target: `github:${m[1]}` }),
  },
  { re: /\bgit:(\/[^\s,;)]+)/g, of: (m) => ({ class: 'git_push', target: `git:${m[1]}` }) },
  {
    re: /\bdeploy:(vercel:[A-Za-z0-9_.-]+|local:\d{1,5})/g,
    of: (m) => ({ class: 'deploy', target: `deploy:${m[1]}` }),
  },
  {
    re: /\bservice:([A-Za-z0-9_.-]+)/g,
    of: (m) => ({ class: 'service_create', target: `service:${m[1]}` }),
  },
];

/**
 * The external targets a brief option NAMES, as grant effects. Only explicit tokens count
 * (`github:org/repo`, a github.com URL, `git:/abs/path`, `deploy:vercel:<p>`, `deploy:local:<port>`,
 * `service:<name>`); an option that names none is sandbox-local work (`workspace`, always inside
 * the grant at level 1+). Limitation: a target written some other way ("the billing repo") is not
 * seen, so it is judged as sandbox-local; the gate on the tools that later touch the repo
 * (`grantCovers` in `decideMissionCall`) still refuses what the grant does not name.
 */
export function optionEffects(option: string): MissionCallEffect[] {
  const out: MissionCallEffect[] = [];
  for (const { re, of } of TARGET_TOKENS) {
    for (const m of option.matchAll(re)) out.push(of(m));
  }
  return out.length > 0 ? out : [{ class: 'workspace', target: 'workspace:adopt' }];
}

/**
 * The `backlog_item` roles of the repair items the mission itself writes: `ci_fix` (`repairCiRed`) and
 * `version_fix` (`fixVerifyFailure`). Their bodies quote output the mission did not write, under `DATA_HEADING`.
 */
const REPAIR_ROLES: ReadonlySet<unknown> = new Set(['ci_fix', 'version_fix']);

/** The headings a repair item's body quotes untrusted output under: a CI log, a diagnosis, a check's evidence. */
const DATA_HEADING = /^##\s+(?:CI failure|Previous attempt|Evidence)\s*$/;

/**
 * The ids of the repair items the mission wrote itself: a `backlog_item` event by `system` whose role is in
 * `REPAIR_ROLES`. Only these have their data sections left out of the grant check (`grantTextOf`); a model-written
 * item that uses the same headings is read whole, so a heading never hides a target the model named.
 */
export function repairItemIds(events: readonly MissionEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'backlog_item' || e.actor !== 'system' || e.refId === null) continue;
    // An unreadable payload names no role (`payloadOf` gives `{}`): the item is read whole.
    if (REPAIR_ROLES.has(payloadOf(e).role)) out.add(e.refId);
  }
  return out;
}

/**
 * `bodyMd` without its data sections: each runs from a `DATA_HEADING` line to the next `## ` heading outside a
 * fenced block (a ``` line opens or closes one), so a heading inside the quoted output never ends it early. The
 * quoted output is data, not what the item intends to touch: a CI log's "github.com/npm/cli" is no target.
 */
export function withoutDataSections(bodyMd: string): string {
  const kept: string[] = [];
  let data = false;
  let fenced = false;
  for (const line of bodyMd.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    else if (!fenced && line.startsWith('## ')) data = DATA_HEADING.test(line);
    if (!data) kept.push(line);
  }
  return kept.join('\n');
}

/**
 * The text a plan item's grant is read over: its title and body, less the body's data sections when the mission
 * wrote the item itself (`repairItemIds`). Pinned by `repair-item-grant.test.ts`.
 */
export function grantTextOf(
  item: Pick<BacklogItem, 'id' | 'title' | 'bodyMd'>,
  repairIds: ReadonlySet<string>,
): string {
  const body = repairIds.has(item.id) ? withoutDataSections(item.bodyMd) : item.bodyMd;
  return `${item.title}\n${body}`;
}

/** Condition 1: every named target is inside the grant at the mission's level. */
export function inGrant(mission: Mission, charter: MissionCharter, option: string): AdoptVerdict {
  for (const effect of optionEffects(option)) {
    const v = grantCovers(charter.grant, mission.level, effect);
    if (!v.ok) {
      return { ok: false, code: 'out_of_grant', detail: `${effect.target}: ${v.code}` };
    }
  }
  return { ok: true };
}

export interface BudgetView {
  store: Pick<MissionStoreNoUpdate, 'spentToday' | 'listReservations'>;
  caps: (missionId: string) => Promise<MissionBudgetCaps>;
  nowMs: number;
}

/**
 * Condition 2: the estimate fits the mission's remaining day and total budget (and the one-off and
 * cross-mission day ceilings `MissionBudget.reserve` also checks). ADVISORY: it reads the same
 * numbers `MissionBudget` counts but holds nothing; the authoritative, race-free check is
 * `MissionBudget.reserve` when the goal's spend is reserved.
 */
export async function fitsBudget(
  mission: Mission,
  estimateUsd: number,
  view: BudgetView,
): Promise<AdoptVerdict> {
  const refuse = (code: AdoptRefusal, detail: string): AdoptVerdict => ({
    ok: false,
    code,
    detail,
  });
  if (!Number.isFinite(estimateUsd) || estimateUsd < 0) {
    return refuse('budget_estimate_invalid', `estimate ${String(estimateUsd)}`);
  }
  const caps = await view.caps(mission.id);
  const day = new Date(view.nowMs).toISOString().slice(0, 10);
  const mine = view.store.spentToday(day, mission.id);
  if (caps.oneOffMaxUsd !== undefined && estimateUsd > caps.oneOffMaxUsd + EPSILON) {
    return refuse('budget_one_off_cap', `$${estimateUsd} > one-off $${caps.oneOffMaxUsd}`);
  }
  const dayUsed = mine.spentUsd + mine.heldUsd;
  if (estimateUsd > caps.dayUsd - dayUsed + EPSILON) {
    return refuse(
      'budget_day_cap',
      `$${estimateUsd} > $${caps.dayUsd} per day less $${dayUsed} used`,
    );
  }
  if (caps.totalUsd !== undefined) {
    let used = 0;
    for (const r of view.store.listReservations(mission.id)) {
      if (r.state === 'spent') used += r.spentUsd ?? r.reservedUsd;
      else if (r.state === 'held' && Date.parse(r.expiresAt) > view.nowMs) used += r.reservedUsd;
    }
    if (estimateUsd > caps.totalUsd - used + EPSILON) {
      return refuse(
        'budget_total_cap',
        `$${estimateUsd} > $${caps.totalUsd} total less $${used} used`,
      );
    }
  }
  if (estimateUsd > 0) {
    if (caps.globalDayUsd === undefined) return refuse('budget_no_global_ceiling', 'no ceiling');
    const all = view.store.spentToday(day);
    if (estimateUsd > caps.globalDayUsd - (all.spentUsd + all.heldUsd) + EPSILON) {
      return refuse('budget_global_day_cap', `$${estimateUsd} over the all-missions day ceiling`);
    }
  }
  return { ok: true };
}

/**
 * Condition 3: the current version (the lowest-ordinal one not `achieved` or `parked`) is not
 * locked against new scope (`locked` or `in_progress`), or the item is a pre-mortem item or
 * `isBug` says it is a bug. No version at all: nothing is locked. Limitation: a backlog item has no
 * bug marker today, so `isBug` is a wiring seam (default: never a bug); only `premortem` is exempt
 * out of the box.
 */
export function scopeOpen(
  mission: Mission,
  item: Pick<BacklogItem, 'sourceKind'> & { versionId?: string | null },
  versions: ReturnType<MissionStoreNoUpdate['listVersions']>,
  isBug: ((item: Pick<BacklogItem, 'sourceKind'>) => boolean) | undefined,
): AdoptVerdict {
  const current = currentVersion(versions);
  if (current === undefined || (current.state !== 'locked' && current.state !== 'in_progress')) {
    return { ok: true };
  }
  if (item.sourceKind === 'premortem' || isBug?.(item) === true) return { ok: true };
  // An item written for the current version (the planner's, `think/version-plan.ts`) IS that
  // version's scope, so the lock does not refuse it (`plan-adopt.test.ts`).
  if (item.versionId === current.versionId) return { ok: true };
  return {
    ok: false,
    code: 'scope_locked',
    detail: `version ${current.versionId} of ${mission.id} is ${current.state}`,
  };
}
