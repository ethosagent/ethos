// The owner's redo of an undone `git_push` / `git_merge` (git-redo.ts) against REAL temp repos: a
// granted bare remote, the mission's staging repo holding the checked commit, and real git.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitExec } from '../git';
import { createGitPushUndoPort } from '../git';
import { createGitMergeRedoPort, createGitPushRedoPort } from '../git-redo';

const run = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const exec: GitExec = async (args, opts) => {
  try {
    const r = await run('git', [...args], { cwd: opts.cwd, env: GIT_ENV });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number; stderr?: string };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: '',
      stderr: err.stderr ?? '',
    };
  }
};
const git = async (cwd: string, ...args: string[]) =>
  (await run('git', args, { cwd, env: GIT_ENV })).stdout.trim();
const tip = async (repo: string, branch: string): Promise<string | null> => {
  try {
    return await git(repo, '--git-dir', repo, 'rev-parse', '--verify', `refs/heads/${branch}`);
  } catch {
    return null;
  }
};

const ZERO = '0'.repeat(40);
const BRANCH = 'mission/g_faf5b3c013224ffa';
let dir: string;
let remote: string;
let staging: string;
let work: string;
let sha: string;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-redo-')));
  remote = join(dir, 'app.git');
  staging = join(dir, 'push-staging.git');
  work = join(dir, 'work');
  mkdirSync(work);
  await git(dir, 'init', '--bare', '-q', '-b', 'main', remote);
  await git(dir, 'init', '--bare', '-q', staging);
  await git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'a.txt'), 'hello');
  await git(work, 'add', 'a.txt');
  await git(work, 'commit', '-q', '-m', 'goal work');
  sha = await git(work, 'rev-parse', 'HEAD');
  // The checked commit is in staging (the lander's bundle put it there); the remote starts EMPTY.
  await git(work, 'push', '-q', staging, `HEAD:refs/incoming/${BRANCH}`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const action = (goalId = 'g1') => ({ id: 'act-1', missionId: 'm1', goalId });
const deps = (verifiedSha: string | null = sha) => ({
  exec,
  verifiedShaOf: () => verifiedSha,
  stagingDirOf: () => staging,
});

describe('git_push redo', () => {
  it('recreates the branch on the remote from staging, create-only', async () => {
    const p = createGitPushRedoPort(deps());
    const recipe = { remote, branch: BRANCH, sha };
    const checked = await p.check(recipe, action());
    expect(checked).toEqual({ ok: true, recipe });
    if (!checked.ok) return;
    expect(await p.apply(checked.recipe, action())).toMatchObject({ ok: true });
    expect(await tip(remote, BRANCH)).toBe(sha);
    // The redo row's recipe is a git_push recipe: the push undo port can take it back again.
    expect(await createGitPushUndoPort(exec)(checked.recipe, action())).toMatchObject({ ok: true });
    expect(await tip(remote, BRANCH)).toBeNull();
  });

  it('refuses a sha that is no longer the goal verifiedSha, and one already there', async () => {
    const recipe = { remote, branch: BRANCH, sha };
    expect(await createGitPushRedoPort(deps('c'.repeat(40))).check(recipe, action())).toEqual({
      ok: false,
      code: 'not_verified',
    });
    const p = createGitPushRedoPort(deps());
    const c = await p.check(recipe, action());
    if (!c.ok) throw new Error('expected ok');
    await p.apply(c.recipe, action());
    expect(await p.check(recipe, action())).toEqual({ ok: false, code: 'already_there' });
  });
});

describe('git_merge redo', () => {
  const mergeRecipe = () => ({ remote, branch: 'main', from: ZERO, to: sha });
  /** The commit reaches the remote the way the push redo brings it: as the goal branch. */
  const pushBranch = () => git(work, 'push', '-q', remote, `HEAD:refs/heads/${BRANCH}`);

  it('fast-forwards an EMPTY main back to the merged sha (empty counts as contained)', async () => {
    await pushBranch();
    const p = createGitMergeRedoPort(deps());
    const checked = await p.check(mergeRecipe(), action());
    expect(checked).toEqual({ ok: true, recipe: mergeRecipe() });
    if (!checked.ok) return;
    expect(await p.apply(checked.recipe, action())).toMatchObject({ ok: true });
    expect(await tip(remote, 'main')).toBe(sha);
    expect(await p.check(mergeRecipe(), action())).toEqual({ ok: false, code: 'already_merged' });
  });

  it('refuses when main moved to something the sha does not contain', async () => {
    await pushBranch();
    const other = join(dir, 'other');
    mkdirSync(other);
    await git(other, 'init', '-q', '-b', 'main');
    writeFileSync(join(other, 'b.txt'), 'someone else');
    await git(other, 'add', 'b.txt');
    await git(other, 'commit', '-q', '-m', 'unrelated');
    await git(other, 'push', '-q', remote, 'main');
    const p = createGitMergeRedoPort(deps());
    expect(await p.check(mergeRecipe(), action())).toEqual({ ok: false, code: 'not_fast_forward' });
    expect(await tip(remote, 'main')).not.toBe(sha);
  });

  it('refuses a sha the remote does not hold (redo the push first) and an unverified one', async () => {
    expect(await createGitMergeRedoPort(deps()).check(mergeRecipe(), action())).toEqual({
      ok: false,
      code: 'sha_not_on_remote',
    });
    await pushBranch();
    expect(await createGitMergeRedoPort(deps(null)).check(mergeRecipe(), action())).toEqual({
      ok: false,
      code: 'not_verified',
    });
  });

  it('apply is a compare-and-swap: main that moved after the check fails it', async () => {
    await pushBranch();
    const p = createGitMergeRedoPort(deps());
    const checked = await p.check(mergeRecipe(), action());
    if (!checked.ok) throw new Error('expected ok');
    await git(work, 'push', '-q', remote, 'HEAD:refs/heads/main');
    expect(await p.apply({ ...mergeRecipe(), to: sha, from: ZERO }, action())).toMatchObject({
      ok: false,
    });
  });
});
