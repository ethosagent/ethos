import type {
  BacklogItem,
  Goal,
  Mission,
  MissionActor,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';
import { landStallFix } from '../tell/blocked';
import type { AskInput, AskResult } from '../tell/questions';
import { type CiRepairDeps, ciFailureOf, repairCiRed } from './ci-repair';
import { COMMIT_LANDED, landableLevel, landedRef } from './landed';

/** Refusal codes that mean the work landed, or is landing, elsewhere (`merge.ts`: `nothing_to_merge`, the ledger's `in_flight`). */
const IN_PROGRESS = new Set(['nothing_to_merge', 'ledger_in_flight']);

/** What the lander needs from the host: the granted remote, the branch test, the box and the tools. */
export interface LandPort {
  /** The mission's granted bare repo (`grant.git.remote`); undefined when none is granted. */
  remoteOf(missionId: string): Promise<string | undefined>;
  /** True when `sha` is an ancestor of the remote's default branch (`onDefaultBranch`). */
  onDefault(missionId: string, remote: string, sha: string): Promise<boolean>;
  /**
   * The commit the remote's `branch` points at, or '' when there is no such branch. Absent, the lander cannot tell
   * and pushes `mission/<goalId>` as before. Lets it see a branch the coder pushed itself (`branch_exists`).
   */
  branchTip?(missionId: string, remote: string, branch: string): Promise<string>;
  /**
   * True while YOLO is active for the mission (its mode AND the constitution's `missions.allowYolo`), read now.
   * Absent, the lander cannot tell and never says `yolo_off`.
   */
  yoloOf?(missionId: string): Promise<boolean>;
  /**
   * The CI output the repo's hook attached to a red commit (`refs/notes/ci-log`, see `ciFailureOf`), raw; '' when
   * there is none. Absent, a CI repair's brief says the output was not attached.
   */
  ciLogOf?(missionId: string, remote: string, sha: string): Promise<string>;
  /**
   * Runs `git_push` or `git_merge` for the goal's session through the grant gate and the tool
   * itself. A refusal or a failure is `{ ok: false, code }`; nothing here retries. For `ci_not_green`
   * `detail` is what CI said (`red`, `pending`, `none`); absent counts as waiting. `sha` is the goal's
   * checked commit: both tools act on exactly it, from host staging, so no box is asked.
   */
  call(
    missionId: string,
    goalId: string,
    tool: 'git_push' | 'git_merge',
    args: { remote: string; branch: string; sha: string },
  ): Promise<{ ok: true } | { ok: false; code: string; detail?: string }>;
}

/**
 * Why a done item cannot land and only a person can end it. `needs_person_accept`: its goal is still in review.
 * `yolo_off`: the gate refused the mission's own accept because YOLO is off now. `no_checked_commit`: the goal
 * has no checked, verified commit at all. `branch_exists`: both names the checked commit could be pushed under
 * (`mission/<goalId>` and its sha-suffixed twin) already hold other commits on the remote.
 */
export const LAND_STALLS = [
  'needs_person_accept',
  'yolo_off',
  'no_checked_commit',
  'branch_exists',
] as const;
export type LandStall = (typeof LAND_STALLS)[number];

export interface LandResult {
  ciNotGreen: boolean;
  /**
   * True when this call wrote a `commit_landed` marker: a commit the bridge's `landing` wait (`startWaitOf`) saw as
   * unmerged earlier in the tick is now on the default branch, so the runner re-runs the start step once.
   */
  landedNow?: true;
  blocked?: { goalId: string; code: LandStall };
  /**
   * YOLO spent its CI fix rounds on this goal's lineage, or (`refused`) its fix item was turned down for good
   * (`repairCiRed`): `ci_repair_exhausted`, a stop.
   */
  ciRepairExhausted?: { goalId: string; command: string; reason: string; refused?: true };
}

/**
 * The `land_yolo_accepted` question (YOLO OFF only): a goal `mission:auto` accepted while YOLO held is `completed`
 * but unmerged when the owner turns YOLO off. The merge gate no longer counts the mission's accept and a person
 * cannot accept a `completed` goal, so the lander asks the owner ONCE per goal attempt, "Land" or "Leave".
 */
export interface LandYoloAcceptedPort {
  /** The attempt `mission:auto` accepted (via `mission_yolo`) whose `verify_done` recorded `sha`; null when none. */
  attemptOf(goalId: string, sha: string): number | null;
  /** `MissionDecisionService.ask`, the single writer of an owner question (it never asks under YOLO). */
  ask(input: AskInput): Promise<AskResult>;
  /** The owner's answer to the question with `key`: the chosen option and who chose it; null while unanswered. */
  ownerAnswerOf(missionId: string, key: string): { option: number; actor: MissionActor } | null;
  /** Writes a person's `accept` review row for attempt N as `actor` (what `humanAcceptedAt` honours). */
  acceptAsPerson(goalId: string, attemptN: number, actor: MissionActor): void;
}

/** The options of `land_yolo_accepted`: index 0 lands, index 1 leaves the work unmerged. */
export const LAND_YOLO_ACCEPTED_OPTIONS = [
  { label: 'Land', approve: true },
  { label: 'Leave' },
] as const;

export interface MissionLanderDeps {
  view: Pick<MissionStoreNoUpdate, 'getMission' | 'listBacklog' | 'hasEvent'>;
  goals: {
    get(id: string): (Pick<Goal, 'verificationLevel' | 'verifiedSha'> & { status?: string }) | null;
  };
  audit: Pick<MissionAudit, 'append'>;
  port: LandPort;
  /** Absent: a `yolo_off` stall only shows the blocked reason, as before. */
  yoloAccepted?: LandYoloAcceptedPort;
  /** Absent: a red CI is always the owner's `ci_red`, YOLO or not. Present: YOLO repairs it (`repairCiRed`). */
  ciRepair?: CiRepairDeps;
}

/**
 * Lands verified work (owner decision 4, level 2+): for the first `done` plan item, in rank order,
 * whose goal is `verified` at a commit that is not yet on the default branch, push that commit as
 * `mission/<goalId>` from host staging (`git_push` with `sha`: no box is asked, so a goal whose box is
 * gone still lands; enforcer: extensions/tools-missions/src/git.ts `createGitPushTool`, pinned by
 * mission-land.test.ts "needing no box") and fast-forward the default branch to it (`git_merge`). The lander decides
 * nothing about WHETHER a commit may merge: `git_merge` refuses unless the mission is level 2+, the
 * goal is verified at exactly that commit and CI is green (`merge.ts`), and the grant gate runs
 * first on both calls. One goal per tick, so a later item never merges ahead of an earlier one.
 *
 * A refusal other than a waiting `ci_not_green` writes ONE `fyi` per goal and code (`hasEvent` on the
 * refId), so a stuck merge is visible without a card every tick. `ci_not_green` while CI is pending
 * or absent writes nothing: it is the normal wait, and the next tick asks again. While CI is red it
 * writes the `fyi` (code `ci_red`) and `ciNotGreen` is true, which `BlockedTracker` counts. Under YOLO, with
 * `ciRepair` wired, a red CI is the mission's to repair instead (`#repairCi`, `repairCiRed`): a fix item, no `ci_red`.
 * A done item whose goal has no landable commit (not `verified`, or `human` without a sha, or no sha) writes
 * ONE `fyi` (code `no_checked_commit`, with a plain `reason` and the fix) and still stops the lane, so the stall
 * is visible; pinned by `mission-land.test.ts` ("cannot land ... writes ONE fyi").
 * Enforcers of "only verified commits land": `MissionLander` (selection, and it stops at the first
 * done item that has not landed) and the `git_merge` gates (refusal); pinned by
 * `mission-land.test.ts` and, end to end, `mission-think-act-e2e.test.ts`.
 */
export class MissionLander {
  readonly #deps: MissionLanderDeps;

  constructor(deps: MissionLanderDeps) {
    this.#deps = deps;
  }

  /**
   * `ciNotGreen` is true when this tick's merge was refused for want of green CI (`BlockedTracker` counts it).
   * `blocked` names a stall that only a person can end (`LAND_STALLS`), which `BlockedTracker` shows as the
   * `land_blocked` code with its fix.
   */
  async landVerified(mission: Pick<Mission, 'id' | 'level'>): Promise<LandResult> {
    const out: LandResult = { ciNotGreen: false };
    out.ciNotGreen = await this.#land(mission, out);
    return out;
  }

  async #land(mission: Pick<Mission, 'id' | 'level'>, out: LandResult): Promise<boolean> {
    const { view, goals, port } = this.#deps;
    if (mission.level < 2) return false;
    const items = view
      .listBacklog(mission.id)
      .filter((i) => i.sourceKind === 'plan' && i.state === 'done' && i.goalId !== null)
      .sort((a, b) => a.rank - b.rank);
    if (items.length === 0) return false;
    const remote = await port.remoteOf(mission.id);
    for (const item of items) {
      const goalId = item.goalId;
      const goal = goalId === null ? null : goals.get(goalId);
      // A done item that is not verified has not landed either: stop here, so a later item never
      // merges ahead of it (`mission-land.test.ts`, "stops at the first done item that has not landed").
      if (goalId === null) return false;
      // `human` is a person's accept of a checked commit (`finishReview` stamps the sha only then); whether
      // THIS commit may merge is decided by the `git_merge` gate (`defaultVerificationOf`), not here.
      // `landableLevel` (act/landed.ts) is the one definition of which levels land; the bridge's `landing` wait
      // (`startWaitOf`, act/start-wait.ts) reads the same one, so a wait never outlasts what the lander would merge.
      if (!landableLevel(goal?.verificationLevel) || !goal?.verifiedSha) {
        const code = goal?.status === 'needs_review' ? 'needs_person_accept' : 'no_checked_commit';
        this.#block(mission.id, item, goalId, code, out, goal?.verificationLevel);
        return false;
      }
      if (remote === undefined) {
        this.#block(mission.id, item, goalId, 'no_git_grant', out);
        return false;
      }
      if (await port.onDefault(mission.id, remote, goal.verifiedSha)) {
        // Landed (by this lander, a fix item that carried it, or by hand): the bridge's `landing` wait reads this.
        this.#landed(mission.id, item, goalId, goal.verifiedSha, out);
        continue;
      }
      // The goal's branch is `mission/<goalId>` (the seed's `onGoalBranch`); the commit is the checked
      // one. Neither is read from the box, so a goal whose box is gone still lands. The coder may have pushed
      // that name itself at another commit: then the checked commit goes to `mission/<goalId>-<12 of sha>`
      // (and a name already at the checked commit needs no push at all).
      const base = `mission/${goalId}`;
      const names = [base, `${base}-${goal.verifiedSha.slice(0, 12)}`];
      let branch = base;
      let pushedAlready = false;
      if (port.branchTip !== undefined) {
        let free: string | undefined;
        for (const name of names) {
          const tip = await port.branchTip(mission.id, remote, name);
          if (tip === goal.verifiedSha) {
            branch = name;
            pushedAlready = true;
            break;
          }
          if (tip === '' && free === undefined) free = name;
        }
        if (!pushedAlready) {
          if (free === undefined) {
            this.#block(mission.id, item, goalId, 'branch_exists', out);
            return false;
          }
          branch = free;
        }
      }
      const args = { remote, branch, sha: goal.verifiedSha };
      if (!pushedAlready) {
        const pushed = await port.call(mission.id, goalId, 'git_push', args);
        if (!pushed.ok) {
          if (!IN_PROGRESS.has(pushed.code)) {
            this.#block(mission.id, item, goalId, pushed.code, out);
          }
          return false;
        }
      }
      const merged = await port.call(mission.id, goalId, 'git_merge', args);
      if (merged.ok) {
        this.#landed(mission.id, item, goalId, goal.verifiedSha, out);
        return false;
      }
      // Another process's tick landed it (or is landing it) between our check and the call: not a block.
      if (IN_PROGRESS.has(merged.code)) return false;
      if (merged.code !== 'ci_not_green') {
        // The gate refused a `human` goal (`landableAt`) and YOLO is off now: the mission's own accept no longer counts.
        const yoloOff =
          (merged.code === 'not_verified' || merged.code === 'verified_sha_mismatch') &&
          goal.verificationLevel === 'human' &&
          port.yoloOf !== undefined &&
          !(await port.yoloOf(mission.id));
        if (yoloOff && (await this.#ownerLands(mission.id, item, goalId, goal.verifiedSha))) {
          // The owner said "Land": their accept row now satisfies the gate, so merge in this same pass.
          const again = await port.call(mission.id, goalId, 'git_merge', args);
          if (again.ok || IN_PROGRESS.has(again.code)) return false;
          if (again.code === 'ci_not_green' && again.detail !== 'red') return false;
          const red = again.code === 'ci_not_green';
          this.#block(mission.id, item, goalId, red ? 'ci_red' : again.code, out);
          return red;
        }
        this.#block(mission.id, item, goalId, yoloOff ? 'yolo_off' : merged.code, out);
        return false;
      }
      // Pending or no CI yet is the normal wait: quiet, asked again next tick. Red is a failure the
      // owner can act on: one `fyi`, and it counts toward `ci_not_green_repeated`.
      if (merged.detail !== 'red') return false;
      // YOLO repairs a red CI itself: a fix item built on this commit, then the fix lands and this commit with it.
      const repair = await this.#repairCi(mission.id, item, goalId, goal.verifiedSha, remote, out);
      if (repair === 'next') continue;
      if (repair === 'wait') return false;
      this.#block(mission.id, item, goalId, 'ci_red', out);
      return true;
    }
    return false;
  }

  /**
   * YOLO's answer to a red CI on `item`'s checked commit (`repairCiRed`): `next` when its fix item is done (the
   * loop lands the fix, which carries this commit), `wait` while the fix runs or after the rounds are spent
   * (`out.ciRepairExhausted`), `undefined` when YOLO is off or no repair is wired (the owner's `ci_red`, as before).
   * No owner question either way. Pinned by `ci-repair.test.ts`.
   */
  async #repairCi(
    missionId: string,
    item: BacklogItem,
    goalId: string,
    sha: string,
    remote: string,
    out: LandResult,
  ): Promise<'next' | 'wait' | undefined> {
    const { ciRepair, port } = this.#deps;
    if (ciRepair === undefined || port.yoloOf === undefined) return undefined;
    if (!(await port.yoloOf(missionId))) return undefined;
    const raw = (await port.ciLogOf?.(missionId, remote, sha)) ?? '';
    const r = repairCiRed(ciRepair, { id: missionId }, item, goalId, sha, ciFailureOf(raw));
    if (r.kind === 'exhausted') {
      out.ciRepairExhausted = {
        goalId,
        command: r.command,
        reason: r.reason,
        ...(r.refused ? { refused: true as const } : {}),
      };
      return 'wait';
    }
    return r.done ? 'next' : 'wait';
  }

  /**
   * `land_yolo_accepted`: true when the owner answered "Land" and their accept row was just written. Unasked, it
   * asks (one question per goal attempt: the key carries both, and `ask` dedupes an open one); "Leave" or no answer
   * yet is false, and the item stays `yolo_off`. Only reached with YOLO off, so `ask` opens a real question; were
   * YOLO back on, `ask` would write an FYI instead and the mission's own accept lands again by itself.
   * Pinned by mission-yolo-off-land-question.test.ts.
   */
  async #ownerLands(
    missionId: string,
    item: BacklogItem,
    goalId: string,
    sha: string,
  ): Promise<boolean> {
    const q = this.#deps.yoloAccepted;
    if (q === undefined) return false;
    const attemptN = q.attemptOf(goalId, sha);
    if (attemptN === null) return false;
    const key = `land_yolo_accepted:${goalId}:${attemptN}`;
    const answer = q.ownerAnswerOf(missionId, key);
    if (answer === null) {
      await q.ask({
        missionId,
        key,
        text: `The mission accepted the goal for "${item.title}" on its own while YOLO was on. YOLO is off now, so it cannot merge that work by itself. Land it as your accept, or leave it unmerged?`,
        options: LAND_YOLO_ACCEPTED_OPTIONS.map((o) => ({ ...o })),
        recommended: 0,
      });
      return false;
    }
    if (answer.option !== 0) return false;
    q.acceptAsPerson(goalId, attemptN, answer.actor);
    return true;
  }

  /** The `commit_landed` marker (`landedRef`), once per goal: the commit is on the default branch. */
  #landed(
    missionId: string,
    item: BacklogItem,
    goalId: string,
    sha: string,
    out: LandResult,
  ): void {
    const refId = landedRef(goalId);
    if (this.#deps.view.hasEvent(missionId, 'fyi', refId)) return;
    out.landedNow = true;
    this.#deps.audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId,
      payload: {
        code: COMMIT_LANDED,
        title: `${item.title} is merged into the main branch`,
        goal_id: goalId,
        backlog_item_id: item.id,
        sha,
      },
    });
  }

  /** One `fyi` per goal and reason code: the refId carries both, `hasEvent` is the dedupe. */
  #block(
    missionId: string,
    item: BacklogItem,
    goalId: string,
    code: string,
    out: LandResult,
    level?: string | null,
  ): void {
    // A stall only a person can end is shown every tick as a blocked reason (`BlockedTracker`), not just once.
    const stall = LAND_STALLS.find((s) => s === code);
    if (stall !== undefined) out.blocked = { goalId, code: stall };
    const refId = `land:${goalId}:${code}`;
    if (this.#deps.view.hasEvent(missionId, 'fyi', refId)) return;
    const reason = this.#reasonOf(code, item.title, goalId, level);
    this.#deps.audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId,
      payload: {
        code: 'land_blocked',
        title: `Could not land ${item.title}`,
        reason_code: code,
        ...(reason === undefined ? {} : { reason }),
        goal_id: goalId,
        backlog_item_id: item.id,
      },
    });
  }

  /** The owner-facing reason of a stall, with the fix they can do (`landStallFix`); other codes carry none. */
  #reasonOf(
    code: string,
    title: string,
    goalId: string,
    level?: string | null,
  ): string | undefined {
    switch (code) {
      case 'needs_person_accept':
        return `The goal for "${title}" is still in review and waits for a person, so its work cannot be merged and the items after it wait: ${landStallFix(code, goalId)}`;
      case 'yolo_off':
        return `The mission accepted the goal for "${title}" on its own while it was allowed to, but that permission is off now, so the merge was refused and the items after it wait: ${landStallFix(code, goalId)}`;
      case 'no_checked_commit':
        return `The goal for "${title}" ${level === 'human' ? 'was accepted without a checked commit' : 'finished without a checked, verified commit'}, so its work cannot be merged and the items after it wait: ${landStallFix(code, goalId)}`;
      case 'branch_exists':
        return `The goal for "${title}" finished, but the branch it must be pushed under already exists on the remote with other work, so its work cannot be merged and the items after it wait: ${landStallFix(code, goalId)}`;
      default:
        return undefined;
    }
  }
}
