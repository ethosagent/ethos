import {
  deriveWorkspaceKey,
  type MissionActor,
  type Tool,
  type ToolContext,
} from '@ethosagent/types';
import { normalizeGitRemotePath } from './git-remote';
import { asRecord, inputInvalid, missionActor } from './shared';
import { type VerificationOfPort, verifiedRefusal } from './verified-gate';

/**
 * `git_push`: push one branch to the mission's granted LOCAL bare repo (plan Task 2.7, D-P2-6).
 *
 * Guarantees and their enforcers:
 * - "A push goes only to the granted remote": the call is judged BEFORE it runs by the grant gate,
 *   `grantCovers` -> `gitCovers` (extensions/mission-runner/src/act/grant-gate.ts) over this tool's
 *   `GIT_PUSH_META` (act/tool-meta.ts); pinned by `grant-git-remote.test.ts`. This tool also refuses
 *   anything that is not an absolute local path (`normalizeGitRemotePath`), so a URL never reaches
 *   `git` even if the gate were absent (`__tests__/git-push.test.ts`, "refuses a URL remote").
 * - "Recorded before it happens, settled after": `ledger.run` records the intent row, runs the push,
 *   then settles (`MissionActionLedger.run`, action-ledger.test.ts). Pinned here by "records intent
 *   first".
 * - "No shell, no force, no secret": `exec` receives an argv array (never a string); the push is
 *   `--force-with-lease=refs/heads/<b>:` (create-only: the ref must not exist), never `--force`; the
 *   recipe holds a path, a branch and a sha (the ledger's `secret_in_action` guards the rest). Pinned
 *   by "settles failed ... argv with no shell", "pushes create-only" and "a hostile branch never
 *   reaches exec".
 * - "The box never names the remote": the remote check and the push are `where: 'remote'` (host), the
 *   branch travels as a bundle (`bundleOf`). Pinned by "no in-box (worktree) argv names the remote
 *   path" and the real-repo e2e (wiring's mission-git-host-e2e.test.ts).
 * - "A checked commit lands without its box": with `sha` the push reads the commit from the host
 *   staging repo (`cat-file -e <sha>^{commit}`, allow-listed in `stagingAllowed`, packages/wiring/src/
 *   mission-host-git.ts), skips the box rev-parse and `bundleOf`, and first passes the gate `git_merge`
 *   uses (`verifiedRefusal`, verified-gate.ts: `not_verified`, `verified_sha_mismatch`); a sha not in
 *   staging is `sha_not_staged`. Pinned by git-push.test.ts "git_push with a sha" and mission-land.test.ts.
 * - "Undo only deletes what this push made": a branch that already exists on the remote is refused
 *   (`branch_exists`), and the undo deletes the ref only while it still points at the pushed sha
 *   (`git update-ref -d <ref> <sha>` is a compare-and-delete). Pinned by "undo deletes the pushed
 *   branch, and only while ...".
 * Limitation: `main`, `master`, `HEAD` and the remote's own default branch (its `symbolic-ref --short
 *   HEAD`, so `trunk` on a repo made with `init -b trunk`) are refused (`protected_branch`; the last
 *   pinned by "refuses the remote's own default branch"); landing on the default branch is
 *   `git_merge` (Task 3.1, level 2). Limitation: the remote is compared as a path, so a
 *   symlinked spelling of the granted directory is a different remote (`normalizeGitRemotePath`).
 */

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
/**
 * Runs `git <args>` with no shell. Wiring binds it (`createMissionGitExec`, packages/wiring/src/
 * mission-host-git.ts); tests bind it to a local `execFile`. Never throws for a non-zero exit: it
 * returns the code.
 *
 * `where` says where it runs. `worktree`: the call's own workspace, the box its other file and
 * shell tools run in (`workspaceKey`, from `deriveWorkspaceKey(ctx)`), in the box's `/workspace/repo`;
 * the host `cwd` is never sent (D8: it names a directory on this machine). `remote`: the mission's
 * granted bare repo, run on the HOST through an allow-listed git (`createHostGitExec`), never in the
 * box: the box has no path to the repo (G-MSN-GITREPO), and a branch reaches it only as a bundle
 * (`GitBundleOf`). An empty `missionId` (an undo whose action carries none) is refused by the binding.
 */
export interface GitExecOptions {
  cwd: string;
  missionId: string;
  where: 'worktree' | 'remote';
  /** The sandbox workspace key of the calling session; set for `worktree`. */
  workspaceKey?: string;
}
export type GitExec = (args: readonly string[], opts: GitExecOptions) => Promise<GitExecResult>;

export interface GitPushRecordInput {
  missionId: string;
  actor: MissionActor;
  goalId?: string;
  toolName: string;
  class: 'git_push';
  target: string;
  reversible: true;
  undoRecipe: GitPushRecipe;
  idempotencyKey: string;
}
export interface GitPushRecipe {
  remote: string;
  branch: string;
  sha: string;
}

/** The slice of `MissionActionLedger` this tool uses; the real ledger satisfies it structurally. */
export interface GitLedgerPort {
  run(
    input: GitPushRecordInput,
    effect: () => Promise<{ state?: 'done' | 'failed'; result?: unknown }>,
  ): Promise<{ status: string; action: { id: string } }>;
}

/** The mission a call belongs to (wiring resolves it from `ctx.sessionId`), or `null` if none. */
export interface MissionCallRef {
  missionId: string;
  goalId?: string;
}

/**
 * Moves one local branch from the calling session's box to the host as a git bundle and leaves it in
 * the mission's host staging repo (`stagingDir`), after checking the bundle's tip is `sha`
 * (`bundle_mismatch`) and its size is capped (`bundle_too_large`). Wiring binds it
 * (`createBundleTransfer`, mission-git-transfer.ts); it never names the remote.
 */
export type GitBundleOf = (a: {
  missionId: string;
  workspaceKey: string;
  branch: string;
  sha: string;
}) => Promise<{ ok: true; stagingDir: string } | { ok: false; code: string }>;

export interface GitPushDeps extends Partial<VerificationOfPort> {
  ledger: GitLedgerPort;
  exec: GitExec;
  bundleOf: GitBundleOf;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
  /** The mission's host staging repo; the `sha` path reads and pushes from it. Absent: a `sha` push is refused. */
  stagingDirOf?: (missionId: string) => string;
}

export const PROTECTED = new Set(['main', 'master', 'HEAD']);
/** `inBox`'s exit for a box that could not be reached (mission-docker-host.ts: SandboxHolderError and kin). */
const BOX_UNAVAILABLE_EXIT = 126;
export const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** "No such ref" for `update-ref`'s old value: the all-zero sha. */
export const ZERO_SHA = '0'.repeat(40);

/** True when `name` is a plain branch name (no leading dash, no `..`, no odd characters) safe as an argv word. */
export function isPlainBranchName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 200 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.includes('/.') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock')
  );
}

/** `invalid_branch` reason, or `null` when `name` is a plain branch name safe as an argv word. */
function branchProblem(name: unknown): string | null {
  if (!isPlainBranchName(name)) return 'invalid_branch';
  return PROTECTED.has(name) ? 'protected_branch' : null;
}

export const ref = (branch: string): string => `refs/heads/${branch}`;

export function createGitPushTool(
  deps: GitPushDeps,
): Tool<{ remote?: unknown; branch?: unknown; sha?: unknown }> {
  return {
    name: 'git_push',
    description:
      "Push a branch of the workspace repository to the mission's granted local bare repository. " +
      'Only that remote is allowed; a URL or any other path is refused. The branch must not exist on the remote yet, ' +
      'and `main`/`master` are not pushable. The push is recorded and can be undone (the branch is deleted). ' +
      'With `sha` (a commit a goal of this mission verified, already in the mission staging repo) the push needs no box.',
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
        branch: { type: 'string', description: 'Local branch to push, e.g. feat/login' },
        sha: {
          type: 'string',
          description:
            'Optional: a verified commit already in the mission staging repo; pushed from there, not from the box',
        },
      },
    },
    async execute(args, ctx) {
      const remote = normalizeGitRemotePath(args.remote);
      if (remote === null)
        return inputInvalid('out_of_grant: remote must be a local absolute path', 'remote');
      const problem = branchProblem(args.branch);
      if (problem !== null) return inputInvalid(problem, 'branch');
      const branch = args.branch as string;
      const pinned = args.sha;
      if (pinned !== undefined && (typeof pinned !== 'string' || !SHA.test(pinned))) {
        return inputInvalid('invalid_sha: sha must be a full hex commit id', 'sha');
      }
      const mission = await deps.resolveMission(ctx);
      if (mission === null) {
        return { ok: false, code: 'not_available', error: 'not a mission session' };
      }

      const where = {
        cwd: ctx.workingDir,
        missionId: mission.missionId,
        where: 'worktree',
        workspaceKey: deriveWorkspaceKey(ctx),
      } as const;
      let sha: string;
      // With `sha`, the commit is read from the HOST staging repo: no box call, so a goal whose box is
      // gone still lands. The same gate `git_merge` uses (`verifiedRefusal`) judges that sha first.
      let staged: string | undefined;
      if (pinned !== undefined) {
        const unverified = await verifiedRefusal(deps, mission, pinned);
        if (unverified !== null) return unverified;
        staged = deps.stagingDirOf?.(mission.missionId);
        const has =
          staged === undefined
            ? null
            : await deps.exec(['--git-dir', staged, 'cat-file', '-e', `${pinned}^{commit}`], {
                cwd: staged,
                missionId: mission.missionId,
                where: 'remote',
              });
        if (has === null || has.code !== 0) {
          return inputInvalid(
            'sha_not_staged: that commit is not in the mission staging repo',
            'sha',
          );
        }
        sha = pinned;
      } else {
        const head = await deps.exec(['rev-parse', '--verify', `${ref(branch)}^{commit}`], where);
        sha = head.stdout.trim();
        // 126 is the host's "the box could not be reached" (a held or gone box), not a missing branch.
        if (head.code === BOX_UNAVAILABLE_EXIT) {
          return {
            ok: false,
            code: 'execution_failed',
            error: 'box_unavailable: the goal box could not be reached',
          };
        }
        if (head.code !== 0 || !SHA.test(sha)) {
          return inputInvalid('local_branch_missing: no such local branch', 'branch');
        }
      }
      // The remote is read on the HOST (`where: 'remote'`); no argv sent to the box names its path.
      const onRemote = { cwd: remote, missionId: mission.missionId, where: 'remote' } as const;
      // The remote's own default branch is protected whatever it is called: a push of it would CREATE
      // the default branch of an empty repo, and only `git_merge` moves it (`symbolic-ref --short HEAD`
      // is on the host-git allow-list, `remoteAllowed`). Pinned by `git-push.test.ts` (review 3, M3).
      const defaultBranch = await deps.exec(
        ['--git-dir', remote, 'symbolic-ref', '--short', 'HEAD'],
        onRemote,
      );
      if (defaultBranch.code === 0 && defaultBranch.stdout.trim() === branch) {
        return inputInvalid(
          'protected_branch: the remote default branch is not pushable',
          'branch',
        );
      }
      const listed = await deps.exec(
        ['--git-dir', remote, 'for-each-ref', '--format=%(objectname)', ref(branch)],
        onRemote,
      );
      if (listed.code !== 0) {
        return { ok: false, code: 'execution_failed', error: 'remote_unreadable' };
      }
      // A branch already on the remote at ANOTHER commit is refused before anything is recorded. One at
      // THIS commit reaches the ledger: a done row for the same key answers `skip` (a retry), and
      // otherwise the effect below fails it, so no undo can delete a branch this action did not make.
      const remoteSha = listed.stdout.trim().split(/\s+/)[0] ?? '';
      if (remoteSha !== '' && remoteSha !== sha) {
        return inputInvalid('branch_exists: the branch is already on the remote', 'branch');
      }
      const alreadyThere = remoteSha !== '';

      let pushed = false;
      let detail = '';
      try {
        const out = await deps.ledger.run(
          {
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
            toolName: 'git_push',
            class: 'git_push',
            target: `git:${remote}`,
            reversible: true,
            undoRecipe: { remote, branch, sha },
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:git_push:git:${remote}#${branch}@${sha}`,
          },
          async () => {
            if (alreadyThere) {
              detail = 'branch_exists: the branch is already on the remote';
              return { state: 'failed', result: { code: 'branch_exists' } };
            }
            // The branch moves box -> host as a bundle the host checks against the recorded sha, then
            // the host pushes it from its staging repo, create-only (an empty lease value: the ref
            // must not exist). The box never names the remote.
            const bundle =
              staged !== undefined
                ? ({ ok: true, stagingDir: staged } as const)
                : await deps.bundleOf({
                    missionId: mission.missionId,
                    workspaceKey: where.workspaceKey,
                    branch,
                    sha,
                  });
            if (!bundle.ok) {
              detail = bundle.code;
              return { state: 'failed', result: { code: bundle.code } };
            }
            const r = await deps.exec(
              [
                '--git-dir',
                bundle.stagingDir,
                'push',
                `--force-with-lease=${ref(branch)}:`,
                remote,
                `${sha}:${ref(branch)}`,
              ],
              onRemote,
            );
            pushed = r.code === 0;
            detail = pushed ? '' : r.stderr.trim().slice(0, 500);
            return pushed
              ? { result: { remote, branch, sha } }
              : { state: 'failed', result: { code: r.code } };
          },
        );
        if (out.status === 'skip') {
          return { ok: true, value: `already pushed: ${branch} at ${sha} to ${remote}` };
        }
        if (out.status !== 'ran') {
          return { ok: false, code: 'not_available', error: `ledger_${out.status}` };
        }
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return { ok: false, code: 'execution_failed', error: 'git_push_not_recorded' };
      }
      return pushed
        ? { ok: true, value: `pushed ${branch} at ${sha} to ${remote}` }
        : { ok: false, code: 'execution_failed', error: `git push failed: ${detail}` };
    },
  };
}

export type GitUndoResult = { ok: true; result?: unknown } | { ok: false; error: string };

/**
 * The `undoPorts.git_push` recipe runner (wiring passes it to `MissionActionLedger`). The recipe is
 * parsed JSON from the store, so it is re-validated: a path that is not in normal form, a branch
 * that could be an option, or a sha that is not hex is refused. Deletes with `git update-ref -d`
 * against the bare repo itself (no workspace needed), which fails when the ref moved on.
 */
export function createGitPushUndoPort(
  exec: GitExec,
): (recipe: unknown, action: unknown) => Promise<GitUndoResult> {
  return async (recipe, action) => {
    const actionMissionId = asRecord(action).missionId;
    const missionId = typeof actionMissionId === 'string' ? actionMissionId : '';
    const r = asRecord(recipe);
    const remote = normalizeGitRemotePath(r.remote);
    const branch = r.branch;
    const sha = r.sha;
    if (
      remote === null ||
      remote !== r.remote ||
      typeof branch !== 'string' ||
      branchProblem(branch) !== null ||
      typeof sha !== 'string' ||
      !SHA.test(sha)
    ) {
      return { ok: false, error: 'invalid_recipe' };
    }
    const out = await exec(['--git-dir', remote, 'update-ref', '-d', ref(branch), sha], {
      cwd: remote,
      missionId,
      where: 'remote',
    });
    return out.code === 0
      ? { ok: true, result: { deleted: branch } }
      : { ok: false, error: `branch_moved_or_missing: ${out.stderr.trim().slice(0, 300)}` };
  };
}
