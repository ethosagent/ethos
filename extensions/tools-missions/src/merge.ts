import type {
  MissionActor,
  Tool,
  ToolContext,
  ToolResult,
  VerificationLevel,
} from '@ethosagent/types';
import { type GitExec, isPlainBranchName, type MissionCallRef } from './git';
import { normalizeGitRemotePath } from './git-remote';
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
 * - "Only a verified goal, and for `pr_merge` only green CI": the goal's `verificationLevel` must be
 *   exactly `verified` (`deps.verificationOf`; `not_verified` otherwise, also when the call has no
 *   goal), and the PR head's combined status and check runs must all pass with at least one signal
 *   (`ci_not_green`). Both are answered BEFORE `ledger.run`, so a refusal records nothing. Pinned by
 *   "refuses a goal whose verification is ..." and "refuses when CI is ...".
 * - "The merge is pinned to what was checked": `pr_merge` sends the checked head sha, so GitHub
 *   refuses (409) if the branch moved after the CI check. Pinned by "pinned to the head sha".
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
 * Limitation: the `pr_merge` revert recipe is recorded but no `undoPorts.pr_merge` runner exists
 *   (GitHub's REST API has no revert; it is a GraphQL mutation), so `MissionActionLedger.undo`
 *   answers `no_undo_port` for it until one is bound. `git_merge` has its undo port
 *   (`createGitMergeUndoPort`).
 * Limitation: `git_merge` moves the ref with `update-ref`, which does not run the bare repo's
 *   post-receive hook, so the CI script does not run for a merge made this way.
 * Limitation: `pr_merge` needs a GitHub credential; production binds none (plan H1), so it answers
 *   `no_github_credential`. Neither tool is registered for a mission goal yet: the verified-goal and
 *   level ports have no production binding and `MAX_AVAILABLE_LEVEL` is 1 (charter.ts).
 */

const MIN_LEVEL = 2;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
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
  /** The goal's plan 03 verification level, or `null` when it has none or is unknown. */
  verificationOf(mission: { missionId: string; goalId: string }): Promise<VerificationLevel | null>;
}
export interface PrMergeDeps extends MergeGateDeps {
  tokens: GitHubTokenPort;
  net?: PrNetSeams;
}
export interface GitMergeDeps extends MergeGateDeps {
  exec: GitExec;
}

const refusal = (error: string): ToolResult => ({ ok: false, code: 'not_available', error });

/** The refusal for a mission session that may not merge, or `null` when level and verification allow it. */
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
  let verified: VerificationLevel | null = null;
  if (mission.goalId !== undefined) {
    try {
      verified = await deps.verificationOf({
        missionId: mission.missionId,
        goalId: mission.goalId,
      });
    } catch {
      verified = null;
    }
  }
  return verified === 'verified'
    ? null
    : refusal('not_verified: the goal is not verified by the sandboxed verifier');
}

/** True when the commit's status and check runs all pass and there is at least one signal. */
async function ciGreen(
  net: PrNetSeams | undefined,
  token: string,
  repo: string,
  sha: string,
): Promise<boolean> {
  const status = await github(net, token, 'GET', `/repos/${repo}/commits/${sha}/status`);
  const checks = await github(net, token, 'GET', `/repos/${repo}/commits/${sha}/check-runs`);
  if (status === null || checks === null || status.status !== 200 || checks.status !== 200) {
    return false;
  }
  const statusTotal = asRecord(status.json).total_count;
  const checkTotal = asRecord(checks.json).total_count;
  if (typeof statusTotal !== 'number' || typeof checkTotal !== 'number') return false;
  if (statusTotal + checkTotal === 0) return false;
  if (statusTotal > 0 && asRecord(status.json).state !== 'success') return false;
  const runs = asRecord(checks.json).check_runs;
  if (!Array.isArray(runs) || runs.length < checkTotal) return false;
  return runs.every((r) => {
    const run = asRecord(r);
    return (
      run.status === 'completed' &&
      ['success', 'neutral', 'skipped'].includes(String(run.conclusion))
    );
  });
}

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
      const refused = await gateRefusal(deps, mission, 'pr_merge');
      if (refused !== null) return refused;
      const token = await tokenOrNull(deps.tokens, mission.missionId, repo);
      if (token === null) return refusal('no_github_credential');

      let headSha = '';
      let base = '';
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
        if (!SHA.test(headSha) || !isPlainBranchName(base)) {
          return { ok: false, code: 'execution_failed', error: 'pr_unreadable' };
        }
        if (!(await ciGreen(deps.net, token, repo, headSha))) return refusal('ci_not_green');
      } catch {
        return { ok: false, code: 'execution_failed', error: 'github_unreachable' };
      }

      let outcome: { sha: string } | { status: number | null } | null = null;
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
            outcome = { status: res?.status ?? null };
            return { state: 'failed', result: { code: res === null ? 'unreachable' : res.status } };
          },
        );
        if (out.status === 'skip')
          return { ok: true, value: `already merged: #${number} on ${repo}` };
        if (out.status !== 'ran') return refusal(`ledger_${out.status}`);
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return { ok: false, code: 'execution_failed', error: 'pr_merge_not_recorded' };
      }
      const done = outcome as { sha: string } | { status: number | null } | null;
      if (done !== null && 'sha' in done)
        return { ok: true, value: `merged PR #${number} on ${repo}` };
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
      'there. Needs mission level 2 and a goal verified by the sandboxed verifier. Only that remote is allowed; ' +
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
      const refused = await gateRefusal(deps, mission, 'git_merge');
      if (refused !== null) return refused;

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
      const from = await sha(target);
      if (from === null) {
        return { ok: false, code: 'execution_failed', error: 'default_branch_unreadable' };
      }
      if (from === to) return inputInvalid('nothing_to_merge: already at that commit', 'branch');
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
    const out = await exec(['--git-dir', remote, 'update-ref', ref(r.branch), r.from, r.to], {
      cwd: remote,
      missionId,
      where: 'remote',
    });
    return out.code === 0
      ? { ok: true, result: { restored: r.branch, to: r.from } }
      : { ok: false, error: `branch_moved: ${out.stderr.trim().slice(0, 300)}` };
  };
}
