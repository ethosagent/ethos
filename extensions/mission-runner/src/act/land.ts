import type { BacklogItem, Goal, Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';
import { landStallFix } from '../tell/blocked';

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
  blocked?: { goalId: string; code: LandStall };
}

export interface MissionLanderDeps {
  view: Pick<MissionStoreNoUpdate, 'getMission' | 'listBacklog' | 'hasEvent'>;
  goals: {
    get(id: string): (Pick<Goal, 'verificationLevel' | 'verifiedSha'> & { status?: string }) | null;
  };
  audit: Pick<MissionAudit, 'append'>;
  port: LandPort;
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
 * writes the `fyi` (code `ci_red`) and `ciNotGreen` is true, which `BlockedTracker` counts.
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
      const landable =
        goal?.verificationLevel === 'verified' || goal?.verificationLevel === 'human';
      if (!landable || !goal?.verifiedSha) {
        const code = goal?.status === 'needs_review' ? 'needs_person_accept' : 'no_checked_commit';
        this.#block(mission.id, item, goalId, code, out, goal?.verificationLevel);
        return false;
      }
      if (remote === undefined) {
        this.#block(mission.id, item, goalId, 'no_git_grant', out);
        return false;
      }
      if (await port.onDefault(mission.id, remote, goal.verifiedSha)) continue;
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
      if (merged.ok) return false;
      // Another process's tick landed it (or is landing it) between our check and the call: not a block.
      if (IN_PROGRESS.has(merged.code)) return false;
      if (merged.code !== 'ci_not_green') {
        // The gate refused a `human` goal (`landableAt`) and YOLO is off now: the mission's own accept no longer counts.
        const yoloOff =
          (merged.code === 'not_verified' || merged.code === 'verified_sha_mismatch') &&
          goal.verificationLevel === 'human' &&
          port.yoloOf !== undefined &&
          !(await port.yoloOf(mission.id));
        this.#block(mission.id, item, goalId, yoloOff ? 'yolo_off' : merged.code, out);
        return false;
      }
      // Pending or no CI yet is the normal wait: quiet, asked again next tick. Red is a failure the
      // owner can act on: one `fyi`, and it counts toward `ci_not_green_repeated`.
      if (merged.detail !== 'red') return false;
      this.#block(mission.id, item, goalId, 'ci_red', out);
      return true;
    }
    return false;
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
