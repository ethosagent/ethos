// `git_merge` reconcile probe and the local CI answer (`refs/notes/ci`), over a REAL temp bare repo.
// Enforcers: `createGitMergeProbe` and `createGitNotesCi` (git-merge-probe.ts).
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitExec } from '../git';
import { createGitMergeProbe, createGitNotesCi } from '../git-merge-probe';

const run = promisify(execFile);
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const exec: GitExec = async (args, opts) => {
  try {
    const r = await run('git', [...args], { cwd: opts.cwd, env: ENV });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: '',
      stderr: err.stderr ?? '',
    };
  }
};
const git = async (cwd: string, ...args: string[]) =>
  (await run('git', args, { cwd, env: ENV })).stdout.trim();

let dir: string;
let bare: string;
let base: string;
let feat: string;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-merge-probe-')));
  bare = join(dir, 'r.git');
  const work = join(dir, 'work');
  mkdirSync(work);
  await git(dir, 'init', '--bare', '-q', '-b', 'main', bare);
  await git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'a'), '1');
  await git(work, 'add', 'a');
  await git(work, 'commit', '-q', '-m', 'base');
  await git(work, 'remote', 'add', 'origin', bare);
  await git(work, 'push', '-q', 'origin', 'main');
  base = await git(work, 'rev-parse', 'HEAD');
  await git(work, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(work, 'b'), '2');
  await git(work, 'add', 'b');
  await git(work, 'commit', '-q', '-m', 'feat');
  feat = await git(work, 'rev-parse', 'HEAD');
  await git(work, 'push', '-q', 'origin', 'feat');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const action = (recipe: unknown) => ({
  missionId: 'm1',
  undoRecipeJson: recipe === undefined ? null : JSON.stringify(recipe),
});

describe('git_merge probe', () => {
  const probe = createGitMergeProbe(exec);
  const recipe = () => ({ remote: bare, branch: 'main', from: base, to: feat });

  it('is done when the merged commit is an ancestor of the base, even after later commits', async () => {
    await git(bare, '--git-dir', bare, 'update-ref', 'refs/heads/main', feat);
    expect(await probe(action(recipe()))).toBe('done');
  });

  it('is failed when the base is still where it was before the merge', async () => {
    expect(await probe(action(recipe()))).toBe('failed');
  });

  it('is unknown when the base moved elsewhere, the recipe is bad or the repo is unreadable', async () => {
    const other = await git(bare, '--git-dir', bare, 'commit-tree', `${base}^{tree}`, '-m', 'x');
    await git(bare, '--git-dir', bare, 'update-ref', 'refs/heads/main', other);
    expect(await probe(action(recipe()))).toBe('unknown');
    expect(await probe(action(undefined))).toBe('unknown');
    expect(await probe({ missionId: 'm1', undoRecipeJson: '{' })).toBe('unknown');
    expect(await probe(action({ ...recipe(), remote: 'https://x/y.git' }))).toBe('unknown');
    expect(await probe(action({ ...recipe(), remote: join(dir, 'missing.git') }))).toBe('unknown');
  });
});

describe('local CI answer from refs/notes/ci', () => {
  const ciOf = createGitNotesCi(exec);
  const note = (text: string) =>
    git(bare, '--git-dir', bare, 'notes', '--ref=ci', 'add', '-f', '-m', text, feat);

  it('reads green, red and pending; anything else, or no note, is none', async () => {
    expect(await ciOf({ missionId: 'm1', remote: bare, sha: feat })).toBe('none');
    for (const state of ['green', 'red', 'pending'] as const) {
      await note(`${state}\n`);
      expect(await ciOf({ missionId: 'm1', remote: bare, sha: feat })).toBe(state);
    }
    await note('GREEN please');
    expect(await ciOf({ missionId: 'm1', remote: bare, sha: feat })).toBe('none');
  });

  it('a note on another commit does not count, and a non-path remote is none', async () => {
    await note('green');
    expect(await ciOf({ missionId: 'm1', remote: bare, sha: base })).toBe('none');
    expect(await ciOf({ missionId: 'm1', remote: 'https://x/y.git', sha: feat })).toBe('none');
  });

  it('reads the note on the host for the REAL mission id (never the empty id that always refused)', async () => {
    const seen: Array<{ missionId: string; where: string }> = [];
    const spy: GitExec = async (args, opts) => {
      seen.push({ missionId: opts.missionId, where: opts.where });
      return exec(args, opts);
    };
    await note('green');
    expect(await createGitNotesCi(spy)({ missionId: 'm7', remote: bare, sha: feat })).toBe('green');
    expect(seen).toEqual([{ missionId: 'm7', where: 'remote' }]);
    expect(await createGitNotesCi(spy)({ missionId: '', remote: bare, sha: feat })).toBe('none');
    expect(seen).toHaveLength(1);
  });
});
