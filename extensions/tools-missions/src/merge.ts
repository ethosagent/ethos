import type {
  MissionActor,
  Tool,
  ToolContext,
  ToolResult,
  VerificationLevel,
} from '@ethosagent/types';
import { type GitExec, isPlainBranchName, type MissionCallRef } from './git';
import { normalizeGitRemotePath } from './git-remote';
import { type CiState, ciGreen } from './merge-ci';
import {
  type GitHubTokenPort,
  github,
  num,
  type PrNetSeams,
  parseRepo,
  str,
  tokenOrNull,
} from './pr';
import { asRecord, inputInvalid, missionActor } from './shared';

/**
 * Merge on green (plan Task 3.1, level 2): `pr_merge` lands a GitHub PR, `git_merge` fast-forwards
 * the default branch of the mission's granted LOCAL bare repo to a branch `git_push` put there.
 *
 * Guarantees and their enforcers:
 * - "Nothing merges below level 2": the grant gate refuses `pr_merge` and `git_merge` as
 *   `above_level` before the call runs (`LEVEL_ACTION_CLASSES`, act/grant-gate.ts; pinned by
 *   mission-runner `merge-gate.test.ts`). Each tool re-checks `deps.levelOf` first, so a call that
 *   skipped the gate still records and runs nothing (`pr-merge.test.ts` and `git-merge.test.ts`,
 *   "is refused at level 1").
 * - "Only a commit a goal of this mission verified": the gate is keyed by the commit that merges
 *   (`pr_merge`: the PR head; `git_merge`: the branch head). `deps.verificationOf({ missionId, goalId,
 *   sha })` must answer level exactly `verified` (`not_verified` otherwise, also when the call has no
 *   goal; `gateRefusal`, `verifiedRefusal`) with a `sha` equal to that commit, else
 *   `verified_sha_mismatch`, a missing sha too (`shaRefusal`). The default port
 *   (`defaultVerificationOf`, G-MSN-VERIFY) looks for a completed goal of the SAME mission verified at
 *   that sha, so the merging goal need not be the verified one. Pinned by "refuses a goal whose
 *   verification is ...", "asks verificationOf about ...", "verified sha" in pr-merge-gates.test.ts and
 *   "git_merge refuses a branch whose head was never verified".
 * - "Only green CI for that commit": `pr_merge` needs the PR head's combined status, latest check
 *   runs and check suites all completed and passing with at least one `success`, and the PR's
 *   `mergeable_state` `clean` (`ciGreen` in merge-ci.ts; `ci_not_green`, `not_mergeable`).
 *   `git_merge` needs `deps.ciOf` to answer `green` for the branch head; with no port it refuses
 *   `ci_not_green`. All of it is answered BEFORE `ledger.run`, so a refusal records nothing. Pinned
 *   by "refuses when CI is ...", pr-merge-gates.test.ts "pr_merge CI signal" and "git_merge refuses
 *   without green CI for that sha".
 * - "`pr_merge` lands only the mission's own PR": `deps.ownPr` must confirm a done `pr_open` of this
 *   mission for the same repo and number (`not_mission_pr`). Pinned by "refuses a PR the mission did
 *   not open".
 * - "The merge is pinned to what was checked": `pr_merge` sends the checked head sha, so GitHub
 *   refuses (409) if the branch moved after the CI check, and the effect re-reads the PR just before
 *   the PUT and refuses `base_changed` if the base ref or sha moved. Pinned by "pinned to the head
 *   sha" and "refuses base_changed".
 * - "Recorded before it happens, settled after, with an undo recipe": `ledger.run` records the
 *   intent row (class `pr_merge` / `git_merge`, reversible, recipe), runs the effect, then settles.
 *   Pinned by "intent first" in both files. A recipe holds ids and shas, never a token.
 * - "git_merge is a fast-forward and nothing else": refused `not_fast_forward` unless the default
 *   branch is an ancestor of the branch (`merge-base --is-ancestor`), and the ref moves with
 *   `update-ref <ref> <new> <old>`, a compare-and-swap, so a head that moved in between fails the
 *   effect. No shell, no `--force`. Pinned by "refuses a non-fast-forward merge".
 * - "A remote other than the granted path is out of grant": the gate matches `GIT_MERGE_META`
 *   exactly (`gitCovers`, logged `tool_blocked`, never asked; `merge-gate.test.ts`); this tool also
 *   refuses a non-path remote (`normalizeGitRemotePath`), so a URL never reaches `git`.
 * - "A `pr_merge` that got no answer is not settled failed": a timeout or a 5xx on the merge PUT
 *   leaves the intent open (`pr_merge_unconfirmed`) and `createPrMergeProbe` settles it at reconcile
 *   (mission-merge-deploy-ports.test.ts).
 * Limitation: the `pr_merge` undo (`createPrMergeUndoPort`) OPENS a revert pull request through
 *   GitHub's GraphQL `revertPullRequest` mutation; it never merges it, so the owner (or a later
 *   `pr_merge`) lands the revert. The mutation name and its input are written from GitHub's GraphQL
 *   schema as remembered and were not run against the live API: a wrong name answers a GraphQL
 *   error, which the port reports as `revert_failed` (nothing changed). `git_merge` has its undo
 *   port (`createGitMergeUndoPort`).
 * Limitation: the probe cannot tell "the PUT is still in flight" from "never sent": an open,
 *   unmerged PR at reconcile settles `failed`.
 * Limitation: `git_merge` moves the ref with `update-ref`, which does not run the bare repo's
 *   post-receive hook (it does fire `reference-transaction`, git 2.28+), so the CI script does not
 *   run for a merge made this way.
 * CI: wiring binds `ciOf` to `createGitNotesCi` (the `refs/notes/ci` note the repo's post-receive
 *   hook writes), read on the host for the mission's own id; no note is `none` and refuses
 *   `ci_not_green`. Every git call here is `where: 'remote'`, which runs on the host only.
 * Limitation: `pr_merge` needs a GitHub credential; production binds none (plan H1), so it answers
 *   `no_github_credential`. Both tools are on a mission goal's toolset (`MISSION_GOAL_TOOLS`,
 *   packages/wiring/src/mission-act-wiring.ts; the grant gate refuses them `above_level` below
 *   level 2), with the level and verified-goal ports bound in `composeLoopMissions`
 *   (packages/wiring/src/compose-loop-missions.ts).
 */

const MIN_LEVEL = 2;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** "No such ref" for `update-ref`'s old value (and a delete's new value): the all-zero sha. */
const ZERO_SHA = '0'.repeat(40);
const ref = (branch: string): string => `refs/heads/${branch}`;

export interface MergeRecordInput {
  missionId: string;
  actor: MissionActor;
  goalId?: string;
  toolName: 'pr_merge' | 'git_merge';
  class: 'pr_merge' | 'git_merge';
  target: string;
  reversible: true;
  undoRecipe: PrMergeRecipe | GitMergeRecipe;
  idempotencyKey: string;
}

/** The slice of `MissionActionLedger` these tools use; the real ledger satisfies it structurally. */
export interface MergeLedgerPort {
  run(
    input: MergeRecordInput,
    effect: () => Promise<{ state?: 'done' | 'failed'; result?: unknown }>,
  ): Promise<{ status: string; action: { id: string } }>;
}

export interface PrMergeRecipe {
  op: 'revert_pr';
  repo: string;
  number: number;
  headSha: string;
  base: string;
}
export interface GitMergeRecipe {
  remote: string;
  /** The default branch that moved. */
  branch: string;
  /** Its head before the merge (the undo restores it). */
  from: string;
  /** Its head after the merge (the undo applies only while it is still here). */
  to: string;
}

interface MergeGateDeps {
  ledger: MergeLedgerPort;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
  /** The mission's current level. */
  levelOf(missionId: string): number | Promise<number>;
  /**
   * Whether a goal of this mission was verified at `sha` (the commit being merged): its plan 03
   * level and the commit it was verified at, or `null` when none was. A result whose `sha` is not the
   * commit is refused by the tools (`verified_sha_mismatch`). `goalId` is the CALLING goal.
   */
  verificationOf(mission: {
    missionId: string;
    goalId: string;
    sha?: string;
  }): Promise<{ level: VerificationLevel; sha?: string } | null>;
}
export interface PrMergeDeps extends MergeGateDeps {
  tokens: GitHubTokenPort;
  /** True when this mission opened `repo#number` itself (a `done` `pr_open` row); wiring binds it to the ledger. */
  ownPr(pr: { missionId: string; repo: string; number: number }): boolean | Promise<boolean>;
  net?: PrNetSeams;
}
export interface GitMergeDeps extends MergeGateDeps {
  exec: GitExec;
  /** CI for one commit of the granted bare repo. Absent (no production binding yet): `git_merge` refuses `ci_not_green`. */
  ciOf?:
    | ((commit: { missionId: string; remote: string; sha: string }) => Promise<CiState>)
    | undefined;
}

const refusal = (error: string): ToolResult => ({ ok: false, code: 'not_available', error });

const NOT_VERIFIED = 'not_verified: no goal of this mission is verified by the sandboxed verifier';

/**
 * The refusal for a mission session that may not merge at all (level too low, or not a goal
 * session), else `null`. The commit is not known yet; `verifiedRefusal` asks about it.
 */
async function gateRefusal(
  deps: MergeGateDeps,
  mission: MissionCallRef,
  tool: string,
): Promise<ToolResult | null> {
  let level: number;
  try {
    level = await deps.levelOf(mission.missionId);
  } catch {
    return refusal('above_level: the mission level is unknown');
  }
  if (level < MIN_LEVEL) return refusal(`above_level: ${tool} needs mission level ${MIN_LEVEL}`);
  return mission.goalId === undefined ? refusal(NOT_VERIFIED) : null;
}

/**
 * The refusal unless a goal of this mission was verified at exactly `commit` (the PR head or the
 * branch head about to merge): `verificationOf` is keyed by commit, not by the calling goal.
 */
async function verifiedRefusal(
  deps: MergeGateDeps,
  mission: MissionCallRef,
  commit: string,
): Promise<ToolResult | null> {
  let verified: Awaited<ReturnType<MergeGateDeps['verificationOf']>> = null;
  try {
    verified = await deps.verificationOf({
      missionId: mission.missionId,
      goalId: mission.goalId ?? '',
      sha: commit,
    });
  } catch {
    verified = null;
  }
  return verified?.level === 'verified' ? shaRefusal(verified.sha, commit) : refusal(NOT_VERIFIED);
}

/** `null` when the goal was verified at exactly `commit`; a missing sha is a mismatch. */
const shaRefusal = (verifiedSha: string | undefined, commit: string): ToolResult | null =>
  verifiedSha === commit
    ? null
    : refusal('verified_sha_mismatch: the goal was not verified at the commit being merged');

type PrMergeArgs = { repo?: unknown; number?: unknown };

export function createPrMergeTool(deps: PrMergeDeps): Tool<PrMergeArgs> {
  return {
    name: 'pr_merge',
    description:
      "Merge a pull request on the mission's granted GitHub repository. Needs mission level 2, a goal verified " +
      'by the sandboxed verifier, and green CI on the PR head. The merge is recorded with a revert recipe.',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['repo', 'number'],
      properties: {
        repo: { type: 'string', description: 'GitHub repository as org/name, e.g. acme/app' },
        number: { type: 'integer', description: 'Pull request number' },
      },
    },
    async execute(args, ctx) {
      const repo = parseRepo(args.repo);
      if (repo === null) return inputInvalid('repo must be org/name', 'repo');
      const number = num(args, 'number');
      if (number === null) return inputInvalid('number must be a positive integer', 'number');
      const mission = await deps.resolveMission(ctx);
      if (mission === null) return refusal('not a mission session');
      const gated = await gateRefusal(deps, mission, 'pr_merge');
      if (gated !== null) return gated;
      if (!(await deps.ownPr({ missionId: mission.missionId, repo, number }))) {
        return refusal('not_mission_pr: this mission did not open that pull request');
      }
      const token = await tokenOrNull(deps.tokens, mission.missionId, repo);
      if (token === null) return refusal('no_github_credential');

      let headSha = '';
      let base = '';
      let baseSha = '';
      try {
        const pr = await github(deps.net, token, 'GET', `/repos/${repo}/pulls/${number}`);
        if (pr === null || pr.status !== 200) {
          return { ok: false, code: 'execution_failed', error: 'github_unreachable' };
        }
        const rec = asRecord(pr.json);
        if (rec.state !== 'open' || rec.merged === true) return refusal('pr_not_open');
        if (rec.draft === true) return refusal('pr_draft');
        headSha = str(rec.head, 'sha') ?? '';
        base = str(rec.base, 'ref') ?? '';
        baseSha = str(rec.base, 'sha') ?? '';
        if (!SHA.test(headSha) || !SHA.test(baseSha) || !isPlainBranchName(base)) {
          return { ok: false, code: 'execution_failed', error: 'pr_unreadable' };
        }
        const unverified = await verifiedRefusal(deps, mission, headSha);
        if (unverified !== null) return unverified;
        if (rec.mergeable_state !== 'clean') {
          return refusal(`not_mergeable: mergeable_state is ${String(rec.mergeable_state)}`);
        }
        if (!(await ciGreen(deps.net, token, repo, headSha))) return refusal('ci_not_green');
      } catch {
        return { ok: false, code: 'execution_failed', error: 'github_unreachable' };
      }

      let outcome: { sha: string } | { status: number | null } | { refused: string } | null = null;
      let unconfirmed = false;
      try {
        const out = await deps.ledger.run(
          {
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
            toolName: 'pr_merge',
            class: 'pr_merge',
            target: `github:${repo}`,
            reversible: true,
            undoRecipe: { op: 'revert_pr', repo, number, headSha, base },
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:pr_merge:github:${repo}#${number}@${headSha}`,
          },
          async () => {
            let res: Awaited<ReturnType<typeof github>> = null;
            try {
              // The base is re-read just before the PUT: a base that moved since the CI check
              // means the checks ran against a different merge result.
              const again = await github(deps.net, token, 'GET', `/repos/${repo}/pulls/${number}`);
              if (again?.status !== 200) throw new Error('pr_unreadable');
              const nowBase = asRecord(asRecord(again.json).base);
              if (nowBase.ref !== base || nowBase.sha !== baseSha) {
                outcome = { refused: 'base_changed' };
                return { state: 'failed', result: { code: 'base_changed' } };
              }
              res = await github(deps.net, token, 'PUT', `/repos/${repo}/pulls/${number}/merge`, {
                sha: headSha,
                merge_method: 'merge',
              });
            } catch {
              res = null;
            }
            if (res !== null && res.status >= 200 && res.status < 300) {
              const sha = str(res.json, 'sha') ?? '';
              outcome = { sha };
              return { result: { number, repo, sha } };
            }
            // No answer (timeout) or a 5xx: the PR may be merged, so the intent row stays open for
            // `createPrMergeProbe` at reconcile instead of settling failed (pinned by
            // mission-merge-deploy-ports.test.ts "a merge PUT that never answers").
            if (res === null || res.status >= 500) {
              unconfirmed = true;
              throw new Error('pr_merge_unconfirmed');
            }
            outcome = { status: res.status };
            return { state: 'failed', result: { code: res === null ? 'unreachable' : res.status } };
          },
        );
        if (out.status === 'skip')
          return { ok: true, value: `already merged: #${number} on ${repo}` };
        if (out.status !== 'ran') return refusal(`ledger_${out.status}`);
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return {
          ok: false,
          code: 'execution_failed',
          error: unconfirmed
            ? 'pr_merge_unconfirmed: the PR may be merged; the action stays open and is checked at reconcile'
            : 'pr_merge_not_recorded',
        };
      }
      const done = outcome as
        | { sha: string }
        | { status: number | null }
        | { refused: string }
        | null;
      if (done !== null && 'sha' in done)
        return { ok: true, value: `merged PR #${number} on ${repo}` };
      if (done !== null && 'refused' in done) {
        return { ok: false, code: 'not_available', error: done.refused };
      }
      const status = done?.status ?? null;
      return {
        ok: false,
        code: 'execution_failed',
        error: status === null ? 'github_unreachable' : `github returned ${status}`,
      };
    },
  };
}

type GitMergeArgs = { remote?: unknown; branch?: unknown };

export function createGitMergeTool(deps: GitMergeDeps): Tool<GitMergeArgs> {
  return {
    name: 'git_merge',
    description:
      "Fast-forward the default branch of the mission's granted local bare repository to a branch already pushed " +
      'there. Needs mission level 2, a goal verified by the sandboxed verifier at that commit, and green CI for it. Only that remote is allowed; ' +
      'a merge that is not a fast-forward is refused. The merge is recorded and can be undone (the branch moves back).',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['remote', 'branch'],
      properties: {
        remote: {
          type: 'string',
          description: 'Absolute path of the granted local bare repo, e.g. /srv/repos/app.git',
        },
        branch: { type: 'string', description: 'Branch on the remote to merge, e.g. feat/login' },
      },
    },
    async execute(args, ctx) {
      const remote = normalizeGitRemotePath(args.remote);
      if (remote === null)
        return inputInvalid('out_of_grant: remote must be a local absolute path', 'remote');
      if (!isPlainBranchName(args.branch)) return inputInvalid('invalid_branch', 'branch');
      const branch = args.branch;
      const mission = await deps.resolveMission(ctx);
      if (mission === null) return refusal('not a mission session');
      const gated = await gateRefusal(deps, mission, 'git_merge');
      if (gated !== null) return gated;

      const where = { cwd: remote, missionId: mission.missionId, where: 'remote' } as const;
      const git = (...a: string[]) => deps.exec(['--git-dir', remote, ...a], where);
      const sha = async (name: string): Promise<string | null> => {
        const r = await git('rev-parse', '--verify', `${ref(name)}^{commit}`);
        const out = r.stdout.trim();
        return r.code === 0 && SHA.test(out) ? out : null;
      };

      const headRef = await git('symbolic-ref', '--short', 'HEAD');
      const target = headRef.stdout.trim();
      if (headRef.code !== 0 || !isPlainBranchName(target)) {
        return { ok: false, code: 'execution_failed', error: 'default_branch_unreadable' };
      }
      if (branch === target) return inputInvalid('branch is the default branch', 'branch');
      const to = await sha(branch);
      if (to === null)
        return inputInvalid('branch_missing: no such branch on the remote', 'branch');
      const unverified = await verifiedRefusal(deps, mission, to);
      if (unverified !== null) return unverified;
      let ci: CiState = 'none';
      try {
        ci = (await deps.ciOf?.({ missionId: mission.missionId, remote, sha: to })) ?? 'none';
      } catch {
        ci = 'none';
      }
      if (ci !== 'green') return refusal(`ci_not_green: CI is ${ci} for ${to}`);
      // HEAD names `target` (read above) but the branch itself may not exist yet: an empty granted
      // repo. The first merge then CREATES it: `from` is the all-zero sha, which `update-ref` takes as
      // "the ref must not exist" (a compare-and-swap against a racing creator) and the undo as "delete".
      const current = await sha(target);
      const from = current ?? ZERO_SHA;
      if (from === to) return inputInvalid('nothing_to_merge: already at that commit', 'branch');
      if (current !== null) {
        const ancestor = await git('merge-base', '--is-ancestor', from, to);
        if (ancestor.code === 1) {
          return inputInvalid(
            'not_fast_forward: the default branch has commits the branch lacks',
            'branch',
          );
        }
        if (ancestor.code !== 0) {
          return { ok: false, code: 'execution_failed', error: 'merge_base_failed' };
        }
      }

      let merged = false;
      let detail = '';
      try {
        const out = await deps.ledger.run(
          {
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
            toolName: 'git_merge',
            class: 'git_merge',
            target: `git:${remote}`,
            reversible: true,
            undoRecipe: { remote, branch: target, from, to },
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:git_merge:git:${remote}#${branch}@${from}->${to}`,
          },
          async () => {
            const r = await git('update-ref', ref(target), to, from);
            merged = r.code === 0;
            detail = merged ? '' : r.stderr.trim().slice(0, 500);
            return merged
              ? { result: { remote, branch: target, from, to } }
              : { state: 'failed', result: { code: r.code } };
          },
        );
        if (out.status === 'skip') {
          return { ok: true, value: `already merged: ${branch} at ${to} into ${target}` };
        }
        if (out.status !== 'ran') return refusal(`ledger_${out.status}`);
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return { ok: false, code: 'execution_failed', error: 'git_merge_not_recorded' };
      }
      return merged
        ? { ok: true, value: `merged ${branch} into ${target} at ${to} (was ${from}) on ${remote}` }
        : { ok: false, code: 'execution_failed', error: `git merge failed: ${detail}` };
    },
  };
}

export type GitMergeUndoResult = { ok: true; result?: unknown } | { ok: false; error: string };

/**
 * The `undoPorts.git_merge` recipe runner (wiring passes it to `MissionActionLedger`). The recipe is
 * parsed JSON from the store, so it is re-validated (path in normal form, plain branch, hex shas).
 * Moves the default branch back with `update-ref <ref> <from> <to>`, a compare-and-swap that fails
 * when the branch has moved on since the merge (pinned by git-merge.test.ts "undo moves ...").
 */
export function createGitMergeUndoPort(
  exec: GitExec,
): (recipe: unknown, action: unknown) => Promise<GitMergeUndoResult> {
  return async (recipe, action) => {
    const actionMissionId = asRecord(action).missionId;
    const missionId = typeof actionMissionId === 'string' ? actionMissionId : '';
    const r = asRecord(recipe);
    const remote = normalizeGitRemotePath(r.remote);
    if (
      remote === null ||
      remote !== r.remote ||
      !isPlainBranchName(r.branch) ||
      typeof r.from !== 'string' ||
      !SHA.test(r.from) ||
      typeof r.to !== 'string' ||
      !SHA.test(r.to)
    ) {
      return { ok: false, error: 'invalid_recipe' };
    }
    // A compare-and-swap rewind on the host; `--create-reflog -m` leaves a line naming the action in
    // the bare repo's reflog. It does not fire the repo's post-receive hook (no CI for the rewind).
    const actionId = asRecord(action).id;
    const note = `ethos undo ${typeof actionId === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(actionId) ? actionId : 'action'}`;
    const out = await exec(
      [
        '--git-dir',
        remote,
        'update-ref',
        '--create-reflog',
        '-m',
        note,
        ref(r.branch),
        r.from,
        r.to,
      ],
      { cwd: remote, missionId, where: 'remote' },
    );
    return out.code === 0
      ? { ok: true, result: { restored: r.branch, to: r.from } }
      : { ok: false, error: `branch_moved: ${out.stderr.trim().slice(0, 300)}` };
  };
}

export type PrMergeUndoResult =
  | { ok: true; result?: unknown }
  | { ok: false; error: string; attempted?: false };

/** The recipe `pr_merge` records, re-validated: it is parsed JSON from the store. */
function prRecipeOf(recipe: unknown): { repo: string; number: number; headSha: string } | null {
  const r = asRecord(recipe);
  const repo = parseRepo(r.repo);
  const number = num(r, 'number');
  return repo === null || number === null || typeof r.headSha !== 'string' || !SHA.test(r.headSha)
    ? null
    : { repo, number, headSha: r.headSha };
}

const REVERT_MUTATION =
  'mutation($id: ID!) { revertPullRequest(input: { pullRequestId: $id }) { revertPullRequest { url } } }';

/** GitHub stamps `created_at` to the second and its clock is not ours: how far before the undo start a PR may be. */
const CLOCK_SKEW_MS = 5_000;

/**
 * The url of an OPEN pull request that is PROVABLY the revert PR a POST of ours created and lost the
 * answer to (review 2 M1), or `null` (also when GitHub cannot be read or the first 100 open PRs hold
 * none). A candidate looks like a revert of PR `number` (`revert-<number>-...` head branch, or the
 * title GitHub gives a revert, BOTH required) AND its head repo is `repo` (not a fork), its author is the token's own
 * login (`GET /user`), its base is `base` (the merged PR's) and it was created at or after
 * `startedAtMs`. More than one such candidate is ambiguous and reuses nothing. A token that cannot
 * read `/user` (an installation token) reuses nothing. Used ONLY
 * after a POST that got no answer, never before one: an open PR somebody else made is not ours.
 */
async function lostRevertOf(
  net: PrNetSeams | undefined,
  token: string,
  o: { repo: string; number: number; title: string | null; base: string; startedAtMs: number },
): Promise<string | null> {
  const me = await github(net, token, 'GET', '/user');
  const login = me !== null && me.status === 200 ? str(me.json, 'login') : null;
  if (login === null) return null;
  const res = await github(net, token, 'GET', `/repos/${o.repo}/pulls?state=open&per_page=100`);
  if (res === null || res.status !== 200 || !Array.isArray(res.json)) return null;
  const ours: string[] = [];
  for (const p of res.json) {
    const pr = asRecord(p);
    const head = asRecord(pr.head);
    const ref = str(head, 'ref') ?? '';
    const url = str(pr, 'html_url');
    const created = Date.parse(str(pr, 'created_at') ?? '');
    const named =
      o.title !== null &&
      ref.startsWith(`revert-${o.number}-`) &&
      str(pr, 'title') === `Revert "${o.title}"`;
    if (
      url !== null &&
      named &&
      str(head.repo, 'full_name')?.toLowerCase() === o.repo.toLowerCase() &&
      str(pr.user, 'login')?.toLowerCase() === login.toLowerCase() &&
      str(pr.base, 'ref') === o.base &&
      Number.isFinite(created) &&
      created >= o.startedAtMs - CLOCK_SKEW_MS
    ) {
      ours.push(url);
    }
  }
  // Ambiguous (two look ours): reuse nothing, the undo answers `github_unreachable`.
  return ours.length === 1 ? (ours[0] ?? null) : null;
}

/**
 * The `undoPorts.pr_merge` runner: opens a revert pull request for the merged PR (GraphQL
 * `revertPullRequest`, see the limitation in the file header). It runs only for a PR that GitHub
 * reports merged at the recorded head; anything else answers `attempted: false` (nothing changed,
 * the merge stays `done`). The revert PR url GitHub answers is the one the ledger records (the undo
 * row's `result.revertPr`); a POST that got no answer reuses a PR only when `lostRevertOf` proves it
 * is ours (same repo head, the token's own login, the merged PR's base, created since the undo
 * started), never one found before the POST (pr-merge-undo-retry.test.ts: fork, other author, earlier
 * PR, other base, impostor). Limitation: only the first 100 open PRs are searched; a token that
 * cannot read `GET /user` reuses nothing (the undo answers `github_unreachable`, and `undo_failed`
 * is final, so the owner checks GitHub by hand); the ledger runs one undo per action, so a lost
 * answer is never retried by the port. Pinned by mission-merge-deploy-ports.test.ts "pr_merge undo".
 */
export function createPrMergeUndoPort(deps: {
  tokens: GitHubTokenPort;
  net?: PrNetSeams;
}): (recipe: unknown, action: { missionId: string }) => Promise<PrMergeUndoResult> {
  return async (recipe, action) => {
    const r = prRecipeOf(recipe);
    if (r === null) return { ok: false, error: 'invalid_recipe', attempted: false };
    const token = await tokenOrNull(deps.tokens, action.missionId, r.repo);
    if (token === null) return { ok: false, error: 'no_github_credential', attempted: false };
    try {
      const pr = await github(deps.net, token, 'GET', `/repos/${r.repo}/pulls/${r.number}`);
      const nodeId = str(pr?.json, 'node_id');
      if (pr === null || pr.status !== 200 || nodeId === null) {
        return { ok: false, error: 'github_unreachable', attempted: false };
      }
      if (asRecord(pr.json).merged !== true || str(asRecord(pr.json).head, 'sha') !== r.headSha) {
        return { ok: false, error: 'not_merged_at_recorded_head', attempted: false };
      }
      const base = str(asRecord(pr.json).base, 'ref');
      if (base === null) return { ok: false, error: 'github_unreachable', attempted: false };
      const startedAtMs = Date.now();
      const res = await github(deps.net, token, 'POST', '/graphql', {
        query: REVERT_MUTATION,
        variables: { id: nodeId },
      });
      if (res === null) {
        // No answer: the PR may exist. Report it only if it is provably ours (`lostRevertOf`).
        const made = await lostRevertOf(deps.net, token, {
          repo: r.repo,
          number: r.number,
          title: str(pr.json, 'title'),
          base,
          startedAtMs,
        });
        return made !== null
          ? { ok: true, result: { revertPr: made, reused: true } }
          : { ok: false, error: 'github_unreachable' };
      }
      // GraphQL answers 200 with `errors` and no `data` when the mutation is refused.
      const data = asRecord(asRecord(res.json).data);
      const reverted = str(asRecord(data.revertPullRequest).revertPullRequest, 'url');
      return res.status >= 200 && res.status < 300 && reverted !== null
        ? { ok: true, result: { revertPr: reverted } }
        : { ok: false, error: `revert_failed: github returned ${res.status}` };
    } catch {
      return { ok: false, error: 'github_unreachable' };
    }
  };
}

/**
 * The `probes.pr_merge` runner for reconcile: `GET /repos/{repo}/pulls/{n}`; merged at the recorded
 * head is `done`, a PR that is not merged is `failed`, anything else (no credential, no answer, 5xx,
 * a different head, an unreadable recipe) is `unknown`. Structurally an `ActionProbe`.
 */
export function createPrMergeProbe(deps: {
  tokens: GitHubTokenPort;
  net?: PrNetSeams;
}): (action: {
  missionId: string;
  undoRecipeJson: string | null;
}) => Promise<'done' | 'failed' | 'unknown'> {
  return async (action) => {
    let r: ReturnType<typeof prRecipeOf> = null;
    try {
      r = prRecipeOf(JSON.parse(action.undoRecipeJson ?? 'null'));
    } catch {
      r = null;
    }
    if (r === null) return 'unknown';
    try {
      const token = await tokenOrNull(deps.tokens, action.missionId, r.repo);
      if (token === null) return 'unknown';
      const pr = await github(deps.net, token, 'GET', `/repos/${r.repo}/pulls/${r.number}`);
      if (pr === null || pr.status !== 200) return 'unknown';
      const rec = asRecord(pr.json);
      if (rec.merged === true) return str(rec.head, 'sha') === r.headSha ? 'done' : 'unknown';
      return rec.merged === false ? 'failed' : 'unknown';
    } catch {
      return 'unknown';
    }
  };
}
