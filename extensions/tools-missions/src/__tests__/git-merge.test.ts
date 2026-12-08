// Task 3.1: `git_merge`. A REAL temp bare repo and REAL git through an exec port that shells out
// locally (the port wiring binds to the sandbox); only the ledger is a structural fake. The grant
// gate's out-of-grant `tool_blocked` is pinned by mission-runner's merge-gate.test.ts.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Tool, VerificationLevel } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitExec } from '../git';
import { createGitMergeTool, createGitMergeUndoPort, type GitMergeDeps } from '../merge';
import { ctx } from './fixtures';
import { fakeMergeLedger } from './merge-fixtures';

const run = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

const calls: string[][] = [];
const realExec: GitExec = async (args, opts) => {
  calls.push([...args]);
  try {
    const r = await run('git', [...args], { cwd: opts.cwd, env: GIT_ENV });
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
  (await run('git', args, { cwd, env: GIT_ENV })).stdout.trim();

let dir: string;
let bare: string;
let work: string;
let base: string;
let feat: string;

beforeEach(async () => {
  calls.length = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-merge-')));
  bare = join(dir, 'auth-flow.git');
  work = join(dir, 'work');
  mkdirSync(work);
  await git(dir, 'init', '--bare', '-q', '-b', 'main', bare);
  await git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'a.txt'), 'hello');
  await git(work, 'add', 'a.txt');
  await git(work, 'commit', '-q', '-m', 'base');
  await git(work, 'remote', 'add', 'origin', bare);
  await git(work, 'push', '-q', 'origin', 'main');
  base = await git(work, 'rev-parse', 'HEAD');
  await git(work, 'checkout', '-q', '-b', 'feat/login');
  writeFileSync(join(work, 'b.txt'), 'login');
  await git(work, 'add', 'b.txt');
  await git(work, 'commit', '-q', '-m', 'login');
  feat = await git(work, 'rev-parse', 'HEAD');
  await git(work, 'push', '-q', 'origin', 'feat/login');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The verified sha defaults to the pushed branch's head and CI to green; `over` changes either. */
function setup(
  level = 2,
  verification: VerificationLevel | null = 'verified',
  over: Partial<GitMergeDeps> = {},
  verifiedSha: string | null = feat,
) {
  const l = fakeMergeLedger();
  const tool = createGitMergeTool({
    ledger: l.ledger,
    exec: realExec,
    resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
    levelOf: async () => level,
    verificationOf: async () =>
      verification === null
        ? null
        : { level: verification, ...(verifiedSha !== null ? { sha: verifiedSha } : {}) },
    ciOf: async () => 'green',
    ...over,
  }) as Tool;
  return { tool, ...l };
}
const go = (tool: Tool, args: unknown) => tool.execute(args, ctx());
const head = (branch: string) => git(bare, '--git-dir', bare, 'rev-parse', `refs/heads/${branch}`);

describe('git_merge', () => {
  it('fast-forwards the default branch and records the previous head as the undo recipe', async () => {
    const s = setup();
    const r = await go(s.tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: true });
    expect(await head('main')).toBe(feat);
    const row = [...s.rows.values()][0];
    expect(row).toMatchObject({ state: 'done' });
    expect(row?.input).toMatchObject({
      toolName: 'git_merge',
      class: 'git_merge',
      target: `git:${bare}`,
      reversible: true,
      undoRecipe: { remote: bare, branch: 'main', from: base, to: feat },
    });
  });

  it('asks verificationOf about the branch head it is about to merge (G-MSN-VERIFY)', async () => {
    const asked: unknown[] = [];
    const s = setup(2, 'verified', {
      verificationOf: async (m) => {
        asked.push(m);
        return { level: 'verified', sha: m.sha ?? '' };
      },
    });
    expect(await go(s.tool, { remote: bare, branch: 'feat/login' })).toMatchObject({ ok: true });
    expect(asked).toEqual([{ missionId: 'm1', goalId: 'g1', sha: feat }]);
  });

  it('records intent before the ref moves', async () => {
    const s = setup();
    const exec: GitExec = async (args, o) => {
      if (args.includes('update-ref') && s.stateNow() !== 'intent') throw new Error('no intent');
      return realExec(args, o);
    };
    const t = setup(2, 'verified', { ledger: s.ledger, exec }).tool;
    expect(await go(t, { remote: bare, branch: 'feat/login' })).toMatchObject({ ok: true });
  });

  it('git_merge refuses a branch whose head was never verified', async () => {
    for (const sha of [null, base]) {
      const s = setup(2, 'verified', {}, sha);
      const r = await go(s.tool, { remote: bare, branch: 'feat/login' });
      expect(r).toMatchObject({
        ok: false,
        error: expect.stringContaining('verified_sha_mismatch'),
      });
      expect(await head('main')).toBe(base);
      expect(s.rows.size).toBe(0);
    }
  });

  it('git_merge refuses without green CI for that sha', async () => {
    const asked: unknown[] = [];
    for (const ci of ['red', 'pending', 'none'] as const) {
      const s = setup(2, 'verified', {
        ciOf: async (q) => {
          asked.push(q);
          return ci;
        },
      });
      const r = await go(s.tool, { remote: bare, branch: 'feat/login' });
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('ci_not_green') });
      expect(s.rows.size).toBe(0);
    }
    // The port is asked for the real mission id, so the host reads the note for that mission.
    expect(asked[0]).toEqual({ missionId: 'm1', remote: bare, sha: feat });
    // No `ciOf` bound (production today): refused too.
    const unbound = setup(2, 'verified', { ciOf: undefined });
    expect(await go(unbound.tool, { remote: bare, branch: 'feat/login' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('ci_not_green'),
    });
    expect(await head('main')).toBe(base);
  });

  it('refuses a non-fast-forward merge: nothing recorded, main unchanged', async () => {
    await git(work, 'checkout', '-q', 'main');
    writeFileSync(join(work, 'c.txt'), 'diverged');
    await git(work, 'add', 'c.txt');
    await git(work, 'commit', '-q', '-m', 'diverge');
    await git(work, 'push', '-q', 'origin', 'main');
    const moved = await head('main');
    const s = setup();
    const r = await go(s.tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('not_fast_forward') });
    expect(await head('main')).toBe(moved);
    expect(s.rows.size).toBe(0);
  });

  it('refuses any remote other than a local absolute path as out_of_grant, without running git', async () => {
    const s = setup();
    for (const remote of ['https://github.com/acme/site.git', 'git@github.com:acme/site.git']) {
      const r = await go(s.tool, { remote, branch: 'feat/login' });
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('out_of_grant') });
    }
    expect(calls).toEqual([]);
    expect(s.rows.size).toBe(0);
  });

  it('is refused at level 1: git never runs, nothing recorded', async () => {
    const s = setup(1);
    const r = await go(s.tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('above_level') });
    expect(calls).toEqual([]);
    expect(await head('main')).toBe(base);
    expect(s.rows.size).toBe(0);
  });

  it.each([null, 'unverified', 'human'] as const)(
    'refuses a goal whose verification is %s',
    async (v) => {
      const s = setup(2, v);
      const r = await go(s.tool, { remote: bare, branch: 'feat/login' });
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('not_verified') });
      expect(await head('main')).toBe(base);
    },
  );

  it('refuses a hostile or missing branch, and the default branch itself', async () => {
    const s = setup();
    for (const branch of ['--upload-pack=x', 'a..b', 'nope', 'main', 7]) {
      expect(await go(s.tool, { remote: bare, branch })).toMatchObject({ ok: false });
    }
    expect(await head('main')).toBe(base);
    expect(s.rows.size).toBe(0);
  });

  it('undo moves the default branch back, only while it still points at the merged commit', async () => {
    const s = setup();
    await go(s.tool, { remote: bare, branch: 'feat/login' });
    const recipe = [...s.rows.values()][0]?.input.undoRecipe;
    const undo = createGitMergeUndoPort(realExec);
    const seen: string[][] = [];
    const spy: GitExec = (args, opts) => {
      seen.push([...args]);
      return realExec(args, opts);
    };
    expect(
      await createGitMergeUndoPort(spy)(recipe, { missionId: 'm1', id: 'act9' }),
    ).toMatchObject({ ok: true });
    // The rewind leaves a reflog line naming the action (the bare repo keeps no reflog by default).
    expect(seen[0]).toEqual([
      '--git-dir',
      bare,
      'update-ref',
      '--create-reflog',
      '-m',
      'ethos undo act9',
      'refs/heads/main',
      base,
      feat,
    ]);
    expect(await head('main')).toBe(base);
    // Already moved off `to`: a second undo is refused rather than clobbering.
    expect(await undo(recipe, { missionId: 'm1' })).toMatchObject({ ok: false });
    expect(await undo({ ...(recipe as object), remote: 'https://x/y.git' }, {})).toEqual({
      ok: false,
      error: 'invalid_recipe',
    });
  });

  // An empty granted repo has HEAD naming `main` but no `main` yet: the first merge creates it, with
  // an all-zero `from` that the compare-and-swap treats as "must not exist", and its undo deletes it.
  describe('an empty granted repo (HEAD names a default branch that does not exist yet)', () => {
    const ZERO = '0'.repeat(40);
    const mainExists = async (repo: string) =>
      (
        await realExec(['--git-dir', repo, 'rev-parse', '--verify', 'refs/heads/main'], {
          cwd: repo,
          missionId: 'm1',
          where: 'remote',
        })
      ).code === 0;
    const emptyRepo = async () => {
      const empty = join(dir, 'empty.git');
      await git(dir, 'init', '--bare', '-q', '-b', 'main', empty);
      await git(work, 'push', '-q', empty, 'feat/login');
      return empty;
    };

    it('creates the default branch at the verified commit and records an all-zero from', async () => {
      const empty = await emptyRepo();
      const s = setup();
      expect(await go(s.tool, { remote: empty, branch: 'feat/login' })).toMatchObject({
        ok: true,
      });
      expect(await git(empty, '--git-dir', empty, 'rev-parse', 'refs/heads/main')).toBe(feat);
      expect([...s.rows.values()][0]?.input.undoRecipe).toEqual({
        remote: empty,
        branch: 'main',
        from: ZERO,
        to: feat,
      });
    });

    it('still refuses an unverified commit and CI that is not green, creating nothing', async () => {
      const empty = await emptyRepo();
      const unverified = setup(2, 'unverified');
      expect(await go(unverified.tool, { remote: empty, branch: 'feat/login' })).toMatchObject({
        ok: false,
      });
      const red = setup(2, 'verified', { ciOf: async () => 'red' });
      expect(await go(red.tool, { remote: empty, branch: 'feat/login' })).toMatchObject({
        ok: false,
        error: expect.stringContaining('ci_not_green'),
      });
      expect(await mainExists(empty)).toBe(false);
    });

    it('undo deletes the branch it created, only while it still points at the merged commit', async () => {
      const empty = await emptyRepo();
      const s = setup();
      await go(s.tool, { remote: empty, branch: 'feat/login' });
      const recipe = [...s.rows.values()][0]?.input.undoRecipe;
      expect(await createGitMergeUndoPort(realExec)(recipe, { missionId: 'm1' })).toMatchObject({
        ok: true,
      });
      expect(await mainExists(empty)).toBe(false);
    });
  });
});
