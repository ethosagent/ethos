import {
  deriveWorkspaceKey,
  type MissionActor,
  type Tool,
  type ToolContext,
} from '@ethosagent/types';
import { normalizeGitRemotePath } from './git-remote';
import { asRecord, inputInvalid, missionActor } from './shared';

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
 * - "No shell, no force, no hooks, no secret": `exec` receives an argv array (never a string);
 *   `--force` is never passed; `--no-verify` skips the workspace's client hooks; the recipe holds a
 *   path, a branch and a sha (the ledger's `secret_in_action` guards the rest). Pinned by "settles
 *   failed ... argv with no shell" and "a hostile branch never reaches exec".
 * - "Undo only deletes what this push made": a branch that already exists on the remote is refused
 *   (`branch_exists`), and the undo deletes the ref only while it still points at the pushed sha
 *   (`git update-ref -d <ref> <sha>` is a compare-and-delete). Pinned by "undo deletes the pushed
 *   branch, and only while ...".
 * Limitation: `main`, `master` and `HEAD` are refused (`protected_branch`); landing on the default
 *   branch is `git_merge` (Task 3.1, level 2). Limitation: the remote is compared as a path, so a
 *   symlinked spelling of the granted directory is a different remote (`normalizeGitRemotePath`).
 */

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
/**
 * Runs `git <args>` with `cwd`, with no shell. Wiring binds it to the mission sandbox
 * (`createSandboxGitExec`); tests bind it to a local `execFile`. Never throws for a non-zero exit:
 * it returns the code.
 *
 * LIMITATION (2.5 review F8, no enforcer): nothing makes `grant.git.remote` reachable from the box.
 * It is a path on the HOST, and a cloud box (e2b, daytona, modal, fly, vercel) cannot see it, so a
 * `git_push` to a host bare repo fails there (the call answers the failed exec; nothing is pushed
 * and nothing escapes the grant). `SandboxSpec` (`packages/types/src/sandbox-provider.ts`) has no
 * mount field and no registered provider binds one, so mounting the remote read-write at the same
 * path (the docker case) needs a frozen-contract change and is not done. Until a grant type names a
 * remote the box can reach (a URL with a credential proxy, a future change), `git_push` is proven
 * against a real bare repo behind a fake box only (`mission-act-e2e.test.ts`).
 *
 * `where` says what `cwd` means. `worktree`: the call's own workspace, the box its other file and
 * shell tools run in (`workspaceKey`, from `deriveWorkspaceKey(ctx)`); the host `cwd` is never sent
 * (D8: it names a directory on this machine). `remote`: the granted bare repo, whose path is the
 * same in every box, run in the mission's box (`missionId`; wiring maps it to `mission:<id>`). An
 * empty `missionId` (an undo whose action carries none) must be refused by the binding.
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

export interface GitPushDeps {
  ledger: GitLedgerPort;
  exec: GitExec;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
}

const PROTECTED = new Set(['main', 'master', 'HEAD']);
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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

const ref = (branch: string): string => `refs/heads/${branch}`;

export function createGitPushTool(deps: GitPushDeps): Tool<{ remote?: unknown; branch?: unknown }> {
  return {
    name: 'git_push',
    description:
      "Push a branch of the workspace repository to the mission's granted local bare repository. " +
      'Only that remote is allowed; a URL or any other path is refused. The branch must not exist on the remote yet, ' +
      'and `main`/`master` are not pushable. The push is recorded and can be undone (the branch is deleted).',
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
      },
    },
    async execute(args, ctx) {
      const remote = normalizeGitRemotePath(args.remote);
      if (remote === null)
        return inputInvalid('out_of_grant: remote must be a local absolute path', 'remote');
      const problem = branchProblem(args.branch);
      if (problem !== null) return inputInvalid(problem, 'branch');
      const branch = args.branch as string;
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
      const head = await deps.exec(['rev-parse', '--verify', `${ref(branch)}^{commit}`], where);
      const sha = head.stdout.trim();
      if (head.code !== 0 || !SHA.test(sha)) {
        return inputInvalid('local_branch_missing: no such local branch', 'branch');
      }
      const listed = await deps.exec(['ls-remote', '--heads', remote, ref(branch)], where);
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
            const r = await deps.exec(
              ['push', '--no-verify', remote, `${branch}:${ref(branch)}`],
              where,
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
