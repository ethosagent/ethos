import type {
  Mission,
  MissionCharter,
  MissionEvent,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import type { ActBridgeResult } from '../act/bridge';
import { breakerEthosBug } from '../act/circuit-breaker';
import {
  countedDiagnoses,
  DIAGNOSIS_CAP,
  diagnosesOf,
  ETHOS_BUG_FIX,
  ethosBugSentence,
} from '../act/diagnose';
import { SEED_BLOCK } from '../act/goal-ended';
import type { LandStall } from '../act/land';
import { VERSION_FIX_ROUNDS, verifyFailedRef } from '../act/version-fix';
import { currentVersion } from '../current-version';
import { AUTO_RETRIES, parkedAsEthosBug, retryCounts } from '../retry-item';
import type { MissionAudit } from './audit';
import { planningDetail, planPendingCopy } from './plan-pending';

/**
 * The live "blocked" reason (P7): a condition that stops a mission, shown while it runs with what to
 * do about it. ONE event kind, `blocked`, with payload `{ code, cleared, sentence?, fix? }`: an open
 * one has `cleared: false` and the owner-facing words; the marker that ends it has `cleared: true`.
 * Chosen over a second kind (`blocked_cleared`) because it changes one union member, not two.
 */
export const BLOCKED_CODES = [
  'v0_unlocked',
  'no_item_source',
  'plan_pending',
  'posture_unknown',
  'budget_exhausted',
  'goal_budget_refused',
  'all_items_parked',
  'item_failed',
  'ci_not_green_repeated',
  'land_blocked',
  'verifier_unverifiable',
  'goal_awaiting_approval',
  'goal_no_checks',
  'goal_checks_unlockable',
  'goal_needs_review',
  'seed_waiting',
  'seed_parked',
  'waiting_earlier_item',
  'no_progress',
  'tick_failed',
  'ethos_bug_suspected',
  'diagnosis_exhausted',
  'diagnosis_blocked',
  'version_verify_failed',
] as const;
export type BlockedCode = (typeof BLOCKED_CODES)[number];

export interface BlockedReason {
  code: BlockedCode;
  sentence: string;
  fix: string;
}

/** The item `item_failed` names: its id, title, how many goal runs it has failed and the last goal's error text, if any. */
export interface FailedItem {
  id: string;
  title: string;
  times: number;
  error?: string;
}

/**
 * The fix for a stall only a person can end (`land_blocked`; the `fyi` reason of `MissionLander` repeats it).
 * Each names a command or a place the owner can actually use: `retryFailedItem` refuses a done item, so a
 * retry is never offered here. Pinned by mission-blocked.test.ts and mission-land.test.ts.
 */
export function landStallFix(code: LandStall, goalId: string): string {
  switch (code) {
    case 'needs_person_accept':
      return `accept it in the goal's review on the Goals page of the web app, or run \`ethos goals review ${goalId} accept\`.`;
    case 'yolo_off':
      return 'answer "Land" to the mission\'s question about this goal (`ethos missions questions`, or the mission page) to merge it as your own accept, or "Leave" to keep it unmerged; or allow it again with `ethos missions settings set allowYolo true` (the mission must still be set to decide for itself) so its own accept counts again.';
    case 'branch_exists':
      return `delete the branch \`mission/${goalId}\` and the one named \`mission/${goalId}-<12 characters of the commit>\` from the granted repository (\`git branch -D <name>\` in it), or merge them by hand; the mission then lands the work on its own.`;
    case 'no_checked_commit':
      return `read what happened with \`ethos goals review ${goalId}\`; the mission cannot merge this work, so merge it by hand from the branch \`mission/${goalId}\`.`;
  }
}

/**
 * Owner-facing words for each code: no internal terms, and a fix that names the exact command or
 * config key (like the preflight Fix lines). Pinned by `mission-blocked.test.ts`, "blocked copy",
 * and the "no internal words" case of `mission-status-copy.test.ts`.
 */
export function blockedCopy(
  code: BlockedCode,
  id: string,
  item?: FailedItem,
  detail?: string,
): { sentence: string; fix: string } {
  switch (code) {
    case 'tick_failed':
      return {
        sentence: `The mission keeps hitting an error: ${detail ?? 'unknown error'}`,
        fix: 'Check `ethos errors --recent 5` and the server log; the mission retries on its own at the next check.',
      };
    case 'v0_unlocked':
      return {
        sentence: 'The first version is not locked, so nothing can start.',
        fix: `Run \`ethos missions questions\` and answer what is waiting, or run \`ethos missions show ${id}\` to see why.`,
      };
    case 'no_item_source':
      return {
        sentence: 'There is nothing to work on yet.',
        fix: `Link an initiative under \`initiatives\` in the mission file, then run \`ethos missions show ${id}\`.`,
      };
    case 'plan_pending':
      return planPendingCopy(detail);
    case 'posture_unknown':
      return {
        sentence: 'It could not confirm it runs inside a safe sandbox, so it did not act.',
        fix: `Run \`ethos missions preflight ${id}\`, follow its Fix lines, then \`ethos missions resume ${id}\`.`,
      };
    case 'budget_exhausted':
      return {
        sentence: "Today's spending limit is used up.",
        fix: 'Wait until tomorrow, or raise `grant.spend.usd_per_day` in the mission file.',
      };
    case 'goal_budget_refused':
      return budgetRefusedCopy(detail);
    case 'all_items_parked':
      return {
        sentence: 'Every item in this version failed or was set aside.',
        fix: `Run \`ethos missions show ${id}\` to see which, then change the version's \`done_when\` in the mission file.`,
      };
    case 'item_failed': {
      const ref = item?.id ?? '<item id>';
      // The goal never started: its workspace folder held files it did not start from (`seedGoalWorkspace`).
      // Nothing was changed, so the fix is the owner's: clear the folder, then retry.
      if (item?.error?.includes('seed_folder_not_empty')) {
        return {
          sentence: `${item.title} could not start ${item.times} times: its workspace folder already holds files the goal did not start from, so nothing was changed.`,
          fix: `Commit, move or remove those files in the workspace folder, then run \`ethos missions idea ${id} ${ref} retry\`.`,
        };
      }
      return {
        sentence:
          item === undefined
            ? 'An item failed three times.'
            : `${item.title} failed ${item.times} times.`,
        fix: `Check the goal's log, then run \`ethos missions idea ${id} ${ref} retry\`, or reject the item with \`ethos missions idea ${id} ${ref} reject\`.`,
      };
    }
    case 'ci_not_green_repeated':
      return {
        sentence:
          'The checks on the repository have failed three times in a row, so nothing is merged.',
        fix: `Open the failing check on the repository and fix it, then run \`ethos missions show ${id}\` to watch the next merge.`,
      };
    case 'land_blocked': {
      // `detail` is `<stall code>\n<goal id>` (`BlockedTracker`).
      const [stall = 'no_checked_commit', goal = '<goal id>'] = (detail ?? '').split('\n');
      const known: LandStall =
        stall === 'needs_person_accept' || stall === 'yolo_off' ? stall : 'no_checked_commit';
      const sentence = {
        needs_person_accept: `Goal ${goal} is still in review, so its work cannot be merged and the items after it wait.`,
        yolo_off: `The mission accepted goal ${goal} on its own while it was allowed to, but that permission is off now, so its work cannot be merged and the items after it wait.`,
        no_checked_commit: `Goal ${goal} finished without a checked, verified commit, so its work cannot be merged and the items after it wait.`,
      }[known];
      const fix = landStallFix(known, goal);
      return { sentence, fix: `${fix.charAt(0).toUpperCase()}${fix.slice(1)}` };
    }
    case 'seed_waiting': {
      // `detail` is `<title>\n<folder>\n<remote>\n<paths>` (`ActBridge`); no paths means the box was unreachable.
      const [title = 'An item', folder = '', remote = '', paths = ''] = (detail ?? '').split('\n');
      if (paths === '') {
        return {
          sentence: `${title} is waiting: its goal box could not be reached.`,
          fix: `It starts again on its own within 10 minutes; if it keeps happening run \`ethos missions preflight ${id}\`.`,
        };
      }
      const main = remote === '' ? 'the remote' : `${remote} main`;
      return {
        sentence: `${title} is waiting: the workspace folder ${folder} has changes that are not on ${main} or in an earlier goal's work (${paths}).`,
        fix: `Move those files out of the folder, or commit them to ${main} yourself; the item starts again on its own within 10 minutes.`,
      };
    }
    case 'seed_parked': {
      // A failed item whose goal kept hitting a seed block (`SEED_REQUEUE_CAP`): `item.error` is the goal's text.
      const ref = item?.id ?? '<item id>';
      const title = item?.title ?? 'An item';
      const paths = /seed_folder_diverged: (.*)$/.exec(item?.error ?? '')?.[1] ?? '';
      const retry = `run \`ethos missions idea ${id} ${ref} retry\``;
      if (paths === '') {
        return {
          sentence: `${title} stopped starting: its goal box could not be reached after several tries.`,
          fix: `Run \`ethos missions preflight ${id}\`, follow its Fix lines, then ${retry}.`,
        };
      }
      return {
        sentence: `${title} stopped starting: its workspace folder still holds changes the goal cannot start from (${paths}).`,
        fix: `Clear the listed files from the workspace folder (move them out, or commit them to the remote yourself), then ${retry}.`,
      };
    }
    case 'waiting_earlier_item': {
      const [title = 'An item', earlier = 'an earlier item', why = 'review'] = (detail ?? '').split(
        '\n',
      );
      // Each wait has the fix that works for ITS state (`ActBridge.#startWait`, pinned by seed-requeue.test.ts).
      if (why === 'approval') {
        return {
          sentence: `${title} waits for ${earlier}, whose checks have not been approved yet.`,
          fix: `Approve ${earlier}'s checks on the Goals page.`,
        };
      }
      if (why === 'recording') {
        return {
          sentence: `${title} waits for ${earlier}, whose finished work is still being saved.`,
          fix: `This clears on its own; if it does not, retry ${earlier}'s goal on the Goals page.`,
        };
      }
      return {
        sentence: `${title} waits for ${earlier}, whose work has not been accepted yet.`,
        fix: `Accept or retry ${earlier}'s goal on the Goals page.`,
      };
    }
    case 'verifier_unverifiable':
      return {
        sentence: 'The finished version cannot be proven to work.',
        fix: 'Set `goals.verifier.mode: required` in config.yaml, then run `ethos missions preflight` to confirm.',
      };
    case 'goal_awaiting_approval':
      return {
        sentence: 'A goal is waiting for its checks to be approved by a person.',
        fix: 'Read the checks with `ethos goals checks <goal id>` (it prints the exact approve command), then approve them with `ethos goals approve <goal id> --rev <n> --sha <prefix>`.',
      };
    case 'goal_no_checks':
      return {
        sentence:
          'A goal finished planning with no checks drafted, so there is nothing to approve.',
        fix: 'Draft the checks yourself with `ethos goals checks draft <goal id>`, read them with `ethos goals checks <goal id>`, then approve them with `ethos goals approve <goal id> --rev <n> --sha <prefix>`.',
      };
    case 'goal_checks_unlockable':
      return {
        sentence:
          'A goal drafted checks that cannot be locked, because a file they lock does not exist in the workspace.',
        fix: 'Reject the checks with `ethos goals reject <goal id> --reason "do not lock files the goal will create"`, so the goal drafts them again without that file. Approving them cannot work.',
      };
    case 'goal_needs_review': {
      // `detail` is `<goal id>\n<reason>` (`BlockedTracker`).
      const [goal = '<goal id>', ...rest] = (detail ?? '').split('\n');
      const reason = rest.join(' ').replace(/\s+/g, ' ').trim();
      const clipped = reason.length > 160 ? `${reason.slice(0, 157)}...` : reason;
      return {
        sentence:
          clipped === ''
            ? `Goal ${goal} needs a person to review it.`
            : `Goal ${goal} needs a person to review it: "${clipped}"`,
        fix: `Read it with \`ethos goals review ${goal}\`, then decide with \`ethos goals review ${goal} retry|accept|reject\`.`,
      };
    }
    case 'no_progress':
      return {
        sentence: 'Nothing has changed for several runs.',
        fix: `Run \`ethos missions show ${id}\` to see what it is waiting on, or \`ethos missions preflight ${id}\`.`,
      };
    case 'ethos_bug_suspected': {
      // `detail` is `<summary>\n<goal id>\n<excerpt>\n<item id>` (`BlockedTracker`); a breaker hold has no item.
      const parts = (detail ?? '').split('\n');
      const [summary = 'an item failed in a way Ethos should have handled', goal = '<goal id>'] =
        parts;
      const [, , excerpt = 'none recorded', ref = '<item id>'] = parts;
      return {
        sentence: ethosBugSentence(summary, goal, excerpt),
        fix: `${ETHOS_BUG_FIX} (\`ethos missions idea ${id} ${ref} retry\`).`,
      };
    }
    case 'diagnosis_exhausted': {
      const ref = item?.id ?? '<item id>';
      return {
        sentence: `${item?.title ?? 'An item'} failed again after ${DIAGNOSIS_CAP} diagnoses, so the mission stopped trying it.`,
        fix: `Read its goals on the Goals page, then run \`ethos missions idea ${id} ${ref} retry\`, or reject it with \`ethos missions idea ${id} ${ref} reject\`.`,
      };
    }
    case 'diagnosis_blocked': {
      // `detail` is `<item id>\n<title>\n<summary>\n<goal id>\n<excerpt>\n<fix>` (`BlockedTracker`).
      const parts = (detail ?? '').split('\n');
      const [ref = '<item id>', title = 'An item', summary = 'it failed', goal = '<goal id>'] =
        parts;
      const [, , , , excerpt = 'none recorded', what = 'read the goal'] = parts;
      return {
        sentence: `${title} stopped because ${summary}. Goal: /goals/${goal}. Evidence: ${excerpt}.`,
        fix: `${what.charAt(0).toUpperCase()}${what.slice(1)}: \`ethos missions idea ${id} ${ref} retry\`.`,
      };
    }
    case 'version_verify_failed': {
      // `detail` is `<item id>\n<title>\n<goal id>\n<check, check...>` (`BlockedTracker`, `fixVerifyFailure`).
      const parts = (detail ?? '').split('\n');
      const [ref = '<item id>', title = 'The version check', goal = '<goal id>', checks = ''] =
        parts;
      return {
        sentence: `${title} still fails after ${VERSION_FIX_ROUNDS} rounds of fixes${checks === '' ? '' : `, on: ${checks}`}. Goal: /goals/${goal}.`,
        fix: `Read the failing checks on the Goals page, fix them, then run \`ethos missions idea ${id} ${ref} retry\`.`,
      };
    }
  }
}

const money = (n: number): string => `$${Number(n.toFixed(2))}`;

const MACHINE_LIMIT = '`ethos missions settings set maxUsdPerDay <n>`';

/**
 * Words for `goal_budget_refused`. `detail` is `<refusal code>\n<goal hold>\n<cap>\n<used>\n<usd_per_day>`
 * (`BlockedTracker.observe`); an absent or odd one reads as the day cap with no numbers.
 */
function budgetRefusedCopy(detail?: string): { sentence: string; fix: string } {
  const [code = 'day_cap', ...nums] = (detail ?? '').split('\n');
  const [usd, cap, used, perDay] = nums.map((n) => Number(n));
  const known = [usd, cap, used].every((n) => n !== undefined && Number.isFinite(n));
  const hold = known ? money(usd as number) : 'its spending limit';
  const left = known ? money(Math.max(0, (cap as number) - (used as number))) : 'too little';
  const capped = known ? money(cap as number) : 'the limit';
  const lower = 'or lower `grant.spend.usd_per_goal`';
  switch (code) {
    case 'total_cap':
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, and only ${left} of the mission's ${capped} total is left.`,
        fix: `Raise \`grant.spend.usd_total\`, ${lower}, in the mission file (owner only).`,
      };
    case 'one_off_cap':
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, which is over the ${capped} limit for one spend.`,
        fix: `Raise \`grant.spend.one_off_max_usd\`, ${lower}, in the mission file (owner only).`,
      };
    case 'global_day_cap':
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, and only ${left} of the ${capped} all missions may spend today on this machine is left.`,
        fix: `Raise the machine limit with ${MACHINE_LIMIT} (owner only), or lower \`grant.spend.usd_per_goal\` in the mission file.`,
      };
    case 'no_global_ceiling':
      return {
        sentence: 'No goal can start: this machine has no daily spending limit for missions set.',
        fix: `Set one with ${MACHINE_LIMIT} (owner only).`,
      };
    default: {
      // The machine limit (or this mission's share of it) is the binding one when it sits under the file's.
      const machine = known && perDay !== undefined && Number.isFinite(perDay) && cap! < perDay;
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, and only ${left} of today's ${capped} is left.`,
        fix: `Raise \`grant.spend.usd_per_day\`, ${lower}, in the mission file (owner only).${
          machine
            ? ` The machine limit also caps it: raise it with ${MACHINE_LIMIT} (owner only).`
            : ''
        }`,
      };
    }
  }
}

type BlockedPayload = { code: BlockedCode; cleared: boolean; sentence?: string; fix?: string };

function payloadOf(e: MissionEvent): BlockedPayload | null {
  if (e.kind !== 'blocked') return null;
  try {
    const p: unknown = JSON.parse(e.payloadJson);
    if (typeof p !== 'object' || p === null) return null;
    const code: unknown = Reflect.get(p, 'code');
    const found = BLOCKED_CODES.find((c) => c === code);
    if (found === undefined) return null;
    const sentence: unknown = Reflect.get(p, 'sentence');
    const fix: unknown = Reflect.get(p, 'fix');
    return {
      code: found,
      cleared: Reflect.get(p, 'cleared') === true,
      ...(typeof sentence === 'string' ? { sentence } : {}),
      ...(typeof fix === 'string' ? { fix } : {}),
    };
  } catch {
    return null;
  }
}

/** The open reasons (oldest first): per code, the newest event decides. */
export function openBlockedAll(events: readonly MissionEvent[]): BlockedReason[] {
  const open = new Map<BlockedCode, BlockedReason>();
  for (const e of events) {
    const p = payloadOf(e);
    if (p === null) continue;
    open.delete(p.code);
    if (!p.cleared && p.sentence !== undefined && p.fix !== undefined) {
      open.set(p.code, { code: p.code, sentence: p.sentence, fix: p.fix });
    }
  }
  return [...open.values()];
}

/** The newest open reason, or `undefined`: what `renderMissionStatus` gets as `blocked`. */
export function openBlockedOf(events: readonly MissionEvent[]): BlockedReason | undefined {
  return openBlockedAll(events).at(-1);
}

export interface BlockedDeps {
  store: Pick<MissionStoreNoUpdate, 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
}

/**
 * Opens a blocked reason. The ONLY writer of an open `blocked` event: at most one is open per code,
 * so a condition that holds for many ticks is one timeline row. Returns true when it wrote.
 * Enforcer of G-MSN-BLOCKED; pinned by `mission-blocked.test.ts`.
 */
export function noteBlocked(
  deps: BlockedDeps,
  mission: Pick<Mission, 'id'>,
  code: BlockedCode,
  item?: FailedItem,
  detail?: string,
  // An open reason whose words changed (`plan_pending`: the attempt count) is replaced by a newer open event.
  refresh = code === 'plan_pending',
): boolean {
  const copy = blockedCopy(code, mission.id, item, detail);
  const open = openBlockedAll(deps.store.listEvents(mission.id)).find((r) => r.code === code);
  if (open !== undefined && (!refresh || open.sentence === copy.sentence)) return false;
  deps.audit.append({
    missionId: mission.id,
    kind: 'blocked',
    actor: 'system',
    refStore: 'missions',
    refId: code,
    payload: { code, cleared: false, ...copy },
  });
  return true;
}

/** Ends an open reason with a `cleared` marker; a code that is not open writes nothing. */
export function clearBlocked(
  deps: BlockedDeps,
  mission: Pick<Mission, 'id'>,
  code: BlockedCode,
): boolean {
  if (!openBlockedAll(deps.store.listEvents(mission.id)).some((r) => r.code === code)) return false;
  deps.audit.append({
    missionId: mission.id,
    kind: 'blocked',
    actor: 'system',
    refStore: 'missions',
    refId: code,
    payload: { code, cleared: true },
  });
  return true;
}

/** The `error` text on the newest `goal_ended` event of `itemId` (`createOnGoalEnded` writes it for a seed failure), else undefined. */
export function lastGoalError(events: readonly MissionEvent[], itemId: string): string | undefined {
  for (const e of [...events].reverse()) {
    if (e.kind !== 'goal') continue;
    try {
      const p: unknown = JSON.parse(e.payloadJson);
      if (p === null || typeof p !== 'object' || Array.isArray(p)) continue;
      const rec = p as Record<string, unknown>;
      if (rec.code !== 'goal_ended' || rec.item_id !== itemId) continue;
      return typeof rec.error === 'string' ? rec.error : undefined;
    } catch {
      continue; // An unreadable payload is not this item's error.
    }
  }
  return undefined;
}

/** What one tick learned. A field that is absent was not checked this tick: its code is left alone. */
export interface BlockedFacts {
  /** `achieveIfDone`'s answer; `blocked` is its refusal code, absent when nothing refused. */
  achieve?: { blocked?: string };
  /**
   * Whether a goal's checks are waiting for a person; `noChecks`: one is parked with none drafted at all;
   * `others`: one is parked for another reason (absent: no other goal, when `noChecks` is set).
   */
  goal?: {
    awaiting: boolean;
    noChecks?: boolean;
    others?: boolean;
    /** One is parked with checks that lock a file the workspace lacks (`lock_mismatch`): approving cannot work (`goal_checks_unlockable`). */
    unlockable?: boolean;
    /** A goal in `needs_review` and why (`goal_needs_review`); absent: none is. */
    review?: { goalId: string; reason: string };
  };
  /**
   * What the goal starts saw: `refused` is the budget's refusal of a goal hold (`goal_budget_refused`);
   * `{}` is a tick that started goals or had none refused, which ends it. Absent: not checked.
   */
  budget?: { refused?: NonNullable<ActBridgeResult['budgetRefused']> };
  /**
   * Whether the merge asked CI and CI was not green, and `blocked`: a done item that only a person can land
   * (`land_blocked`; `MissionLander`'s `LAND_STALLS`).
   */
  land?: { ciNotGreen: boolean; blocked?: { goalId: string; code: LandStall } };
  /** The item the goal starts did not start, and why (`seed_waiting`, `waiting_earlier_item`); absent: none waited. */
  start?: ActBridgeResult['startBlocked'] | undefined;
  /** The message of a step that threw this tick (`tick_failed`, after two in a row); absent: a clean tick. */
  failed?: string;
}

/** What `tick_failed` shows of a thrown value: its first line, at most 200 characters. */
export function failedMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return (text.split('\n')[0] ?? '').slice(0, 200).trim() || 'unknown error';
}

const NOT_PROGRESS: ReadonlySet<string> = new Set(['report', 'fyi', 'blocked']);
const VERIFIER_CODES: ReadonlySet<string> = new Set([
  'not_verified',
  'verifier_error',
  'no_verifier',
]);
const VERSION_LIVE: ReadonlySet<string> = new Set(['locked', 'in_progress', 'achieved', 'parked']);

/** Ticks a condition must hold before it is shown (a normal first tick must not flash a reason). */
const AFTER: Readonly<Partial<Record<BlockedCode, number>>> = {
  v0_unlocked: 2,
  no_item_source: 2,
  plan_pending: 2,
  ci_not_green_repeated: 3,
  no_progress: 6,
  tick_failed: 2,
};

export interface BlockedTrackerDeps extends BlockedDeps {
  store: Pick<MissionStoreNoUpdate, 'listEvents' | 'listBacklog'> &
    Partial<Pick<MissionStoreNoUpdate, 'listVersions' | 'spentToday'>>;
  now?: () => Date;
}

/**
 * Turns what a tick saw into `blocked` events, once per code (`noteBlocked`) and a `cleared` marker
 * when the condition ends (`clearBlocked`). The per-code tick counts are in memory and reset on a
 * restart, so a condition that needs N ticks needs them again after one. Called by
 * `MissionRunner.#tickMission` for level 1 and up.
 */
export class BlockedTracker {
  readonly #deps: BlockedTrackerDeps;
  readonly #streak = new Map<string, number>();
  readonly #mark = new Map<string, string>();

  constructor(deps: BlockedTrackerDeps) {
    this.#deps = deps;
  }

  /** The acting check refused (`posture_unknown`, `posture_unchecked`): shown at once; others are not blocked reasons. */
  refused(mission: Pick<Mission, 'id'>, refusalCode: string): void {
    if (refusalCode === 'posture_unknown' || refusalCode === 'posture_unchecked') {
      noteBlocked(this.#deps, mission, 'posture_unknown');
    }
  }

  observe(mission: Mission, charter: MissionCharter, facts: BlockedFacts): void {
    if (mission.level < 1) return;
    const { store } = this.#deps;
    const day = (this.#deps.now?.() ?? new Date()).toISOString().slice(0, 10);
    const spent = store.spentToday?.(day, mission.id) ?? { spentUsd: 0, heldUsd: 0 };
    const perDay = charter.grant.spend?.usd_per_day;
    const first = [...(store.listVersions?.(mission.id) ?? [])].sort(
      (a, b) => a.ordinal - b.ordinal,
    )[0];
    const planning = planningDetail(store, mission.id);
    const checks: Array<[BlockedCode, boolean]> = [
      ['posture_unknown', false],
      ['budget_exhausted', perDay !== undefined && spent.spentUsd + spent.heldUsd >= perDay],
      ['v0_unlocked', first !== undefined && !VERSION_LIVE.has(first.state)],
      ['plan_pending', planning !== undefined],
      ['no_item_source', planning === undefined && store.listBacklog(mission.id).length === 0],
      ['no_progress', this.#stalled(mission.id)],
    ];
    if (facts.achieve !== undefined) {
      const b = facts.achieve.blocked;
      checks.push(['all_items_parked', b === 'item_not_done']);
      checks.push(['verifier_unverifiable', b !== undefined && VERIFIER_CODES.has(b)]);
    }
    const stuck = this.#spentRetries(mission.id);
    checks.push(['item_failed', stuck !== undefined]);
    const parked = this.#seedParked(mission.id);
    checks.push(['seed_parked', parked !== undefined]);
    const diag = this.#diagnosed(mission.id);
    checks.push(['ethos_bug_suspected', diag.bug !== undefined]);
    checks.push(['diagnosis_exhausted', diag.exhausted !== undefined]);
    checks.push(['diagnosis_blocked', diag.blocked !== undefined]);
    const verifyFailed = this.#verifyFailed(mission.id);
    checks.push(['version_verify_failed', verifyFailed !== undefined]);
    if (facts.goal !== undefined) {
      const none = facts.goal.awaiting && facts.goal.noChecks === true;
      const unlockable = facts.goal.awaiting && facts.goal.unlockable === true;
      checks.push([
        'goal_awaiting_approval',
        facts.goal.awaiting && (!(none || unlockable) || facts.goal.others === true),
      ]);
      checks.push(['goal_no_checks', none]);
      checks.push(['goal_checks_unlockable', unlockable]);
      checks.push(['goal_needs_review', facts.goal.review !== undefined]);
    }
    const refused = facts.budget?.refused;
    if (facts.budget !== undefined) checks.push(['goal_budget_refused', refused !== undefined]);
    if (facts.land !== undefined) {
      checks.push(['ci_not_green_repeated', facts.land.ciNotGreen]);
      checks.push(['land_blocked', facts.land.blocked !== undefined]);
    }
    // `start` is set by every run that reached the goal starts (`undefined` then means nothing waited), so
    // the key's presence says whether to end the reasons; `facts.budget` is set on the same runs.
    if (facts.budget !== undefined || 'start' in facts) {
      checks.push(['seed_waiting', facts.start?.code === 'seed_waiting']);
      checks.push(['waiting_earlier_item', facts.start?.code === 'waiting_earlier_item']);
    }
    checks.push(['tick_failed', facts.failed !== undefined]);
    for (const [code, holds] of checks) {
      // `refused` opens the posture reason; a tick that got this far acted, so it ends it.
      if (this.#held(mission.id, code, holds)) {
        noteBlocked(
          this.#deps,
          mission,
          code,
          code === 'item_failed'
            ? stuck
            : code === 'seed_parked'
              ? parked
              : code === 'diagnosis_exhausted'
                ? diag.exhausted
                : undefined,
          code === 'tick_failed'
            ? facts.failed
            : facts.start?.code === code && code === 'seed_waiting'
              ? facts.start.detail
              : facts.start?.code === code && code === 'waiting_earlier_item'
                ? `${facts.start.title}\n${facts.start.earlierTitle ?? ''}\n${facts.start.earlierWhy ?? 'review'}`
                : facts.land?.blocked && code === 'land_blocked'
                  ? `${facts.land.blocked.code}\n${facts.land.blocked.goalId}`
                  : facts.goal?.review && code === 'goal_needs_review'
                    ? `${facts.goal.review.goalId}\n${facts.goal.review.reason}`
                    : refused && code === 'goal_budget_refused'
                      ? [
                          refused.code,
                          refused.usd,
                          refused.capUsd,
                          refused.usedUsd,
                          perDay ?? '',
                        ].join('\n')
                      : code === 'ethos_bug_suspected'
                        ? diag.bug
                        : code === 'diagnosis_blocked'
                          ? diag.blocked
                          : code === 'version_verify_failed'
                            ? verifyFailed
                            : code === 'plan_pending'
                              ? planning
                              : undefined,
        );
      } else clearBlocked(this.#deps, mission, code);
    }
  }

  /**
   * The first failed item of the current version that YOLO has already retried `AUTO_RETRIES`
   * times: nothing will run it again until the owner retries or rejects it (`retryFailedItems`).
   */
  #spentRetries(missionId: string): FailedItem | undefined {
    const { store } = this.#deps;
    const current = currentVersion(store.listVersions?.(missionId) ?? []);
    if (current === undefined) return undefined;
    const events = store.listEvents(missionId);
    for (const item of store.listBacklog(missionId, 'failed')) {
      const { auto, total } = retryCounts(events, item.id);
      // A goal that could not seed its folder is diagnosed `seed_folder_not_empty` and never retried (plan D1).
      const unseeded = diagnosesOf(events, item.id).some(
        (d) => d.goal_id === (item.goalId ?? 'none') && d.rule === 'seed_folder_not_empty',
      );
      if (item.versionId === current.versionId && (auto >= AUTO_RETRIES || unseeded)) {
        const error = lastGoalError(events, item.id);
        return {
          id: item.id,
          title: item.title,
          times: total + 1,
          ...(error === undefined ? {} : { error }),
        };
      }
    }
    return undefined;
  }

  /**
   * A current-version `failed` item whose last goal error is a seed block: `createOnGoalEnded` fails it only
   * after `SEED_REQUEUE_CAP` requeues, so the owner has to clear the folder (or the box) and retry it.
   */
  #seedParked(missionId: string): FailedItem | undefined {
    const { store } = this.#deps;
    const current = currentVersion(store.listVersions?.(missionId) ?? []);
    const events = store.listEvents(missionId);
    for (const item of store.listBacklog(missionId, 'failed')) {
      const error = lastGoalError(events, item.id);
      if (
        (current === undefined || item.versionId === current.versionId) &&
        error !== undefined &&
        SEED_BLOCK.test(error)
      ) {
        return {
          id: item.id,
          title: item.title,
          times: retryCounts(events, item.id).total + 1,
          error,
        };
      }
    }
    return undefined;
  }

  /**
   * What the failure diagnoses (plan D1) leave open, first item each: `bug`, an item the mission parked as an
   * Ethos bug (`parkedAsEthosBug`) or a breaker class held for one (`breakerEthosBug`); `exhausted`, a
   * current-version `failed` item past `DIAGNOSIS_CAP` whose newest goal was not diagnosed; `blocked`, one
   * whose newest goal's diagnosis is `block` (a seed rule is left to `seed_parked` / `item_failed`).
   */
  #diagnosed(missionId: string): { bug?: string; exhausted?: FailedItem; blocked?: string } {
    const { store } = this.#deps;
    const current = currentVersion(store.listVersions?.(missionId) ?? []);
    const events = store.listEvents(missionId);
    const out: { bug?: string; exhausted?: FailedItem; blocked?: string } = {};
    for (const item of store.listBacklog(missionId, 'parked')) {
      const d = diagnosesOf(events, item.id).at(-1);
      if (d !== undefined && parkedAsEthosBug(events, item.id)) {
        out.bug = [d.summary, d.goal_id, d.evidence_excerpt, item.id].join('\n');
        break;
      }
    }
    const held = out.bug === undefined ? breakerEthosBug(events) : undefined;
    if (held !== undefined) out.bug = [held.summary, held.goalId, held.excerpt].join('\n');
    for (const item of store.listBacklog(missionId, 'failed')) {
      if (current !== undefined && item.versionId !== current.versionId) continue;
      const goal = item.goalId ?? 'none';
      // A verify item past its fix rounds is `version_verify_failed`'s, not a diagnosis reason.
      if (events.some((e) => e.kind === 'fyi' && e.refId === verifyFailedRef(item.id, goal))) {
        continue;
      }
      const d = diagnosesOf(events, item.id).find((x) => x.goal_id === goal);
      if (d === undefined && countedDiagnoses(events, item.id) >= DIAGNOSIS_CAP) {
        out.exhausted ??= { id: item.id, title: item.title, times: DIAGNOSIS_CAP };
      } else if (d?.action === 'block' && !d.rule.startsWith('seed_')) {
        out.blocked ??= [
          item.id,
          item.title,
          d.summary,
          goal,
          d.evidence_excerpt,
          d.fix ?? 'read the goal',
        ].join('\n');
      }
    }
    return out;
  }

  /**
   * A current-version `failed` verify item whose newest goal spent the last fix round (`fixVerifyFailure` wrote
   * its `version_verify_failed` fyi): `<item id>\n<title>\n<goal id>\n<checks>` for `blockedCopy`.
   */
  #verifyFailed(missionId: string): string | undefined {
    const { store } = this.#deps;
    const current = currentVersion(store.listVersions?.(missionId) ?? []);
    const events = store.listEvents(missionId);
    for (const item of store.listBacklog(missionId, 'failed')) {
      if (current !== undefined && item.versionId !== current.versionId) continue;
      const goal = item.goalId ?? 'none';
      const e = events.find((x) => x.kind === 'fyi' && x.refId === verifyFailedRef(item.id, goal));
      if (e === undefined) continue;
      let checks: unknown;
      try {
        checks = (JSON.parse(e.payloadJson) as { checks?: unknown }).checks;
      } catch {
        checks = undefined; // An unreadable payload names no check; the reason still shows.
      }
      const named = Array.isArray(checks) ? checks.filter((c) => typeof c === 'string') : [];
      return [item.id, item.title, goal, named.join(', ')].join('\n');
    }
    return undefined;
  }

  /** True once the condition has held `AFTER[code]` ticks (default 1) in a row. */
  #held(missionId: string, code: BlockedCode, holds: boolean): boolean {
    const key = `${missionId}:${code}`;
    const n = holds ? (this.#streak.get(key) ?? 0) + 1 : 0;
    this.#streak.set(key, n);
    return holds && n >= (AFTER[code] ?? 1);
  }

  /** True when no event but a report, an fyi or a blocked marker arrived since the last look (`#held` counts the ticks). */
  #stalled(missionId: string): boolean {
    const events = this.#deps.store.listEvents(missionId, { limit: 50 });
    const latest = [...events].reverse().find((e) => !NOT_PROGRESS.has(e.kind))?.id ?? '';
    const before = this.#mark.get(missionId);
    this.#mark.set(missionId, latest);
    // The first look only records where things stand.
    return before !== undefined && before === latest;
  }
}
