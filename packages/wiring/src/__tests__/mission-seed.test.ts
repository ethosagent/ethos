// Seeding the box workspace of a native mission goal (`goal:<id>`): /workspace/repo is cloned from a
// HOST bundle of the remote's main, or `git init`ed when the remote is empty; never a network clone.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBundleTransfer, seedGoalWorkspace } from '../mission-git-transfer';
import { type GitRig, git, gitRig } from './mission-git-rig';

let rig: GitRig;
afterEach(() => rig.dispose());

const seed = (r: GitRig, over: Partial<Parameters<typeof seedGoalWorkspace>[0]> = {}) =>
  seedGoalWorkspace(
    {
      host: r.host,
      boxes: r.boxes,
      remoteOf: async () => r.bare,
      stagingDirOf: r.stagingDirOf,
      ...over,
    },
    { missionId: 'm1', workspaceKey: 'goal:g1' },
  );

describe('seedGoalWorkspace', () => {
  it('git-inits /workspace/repo when the remote has no main', async () => {
    rig = gitRig();
    expect(await seed(rig)).toEqual({ ok: true });
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(true);
    expect(git(rig.boxRepo, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    // H2: HEAD is born, so a goal can lock, baseline and be materialized. The first commit holds one
    // placeholder file so the baseline (which refuses an empty tree) can be captured.
    expect(git(rig.boxRepo, 'rev-list', '--all', '--count')).toBe('1');
    expect(git(rig.boxRepo, 'log', '-1', '--format=%s')).toBe('mission m1: start');
    expect(git(rig.boxRepo, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md');
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe(
      '# m1\n\nCreated by an Ethos mission.\n',
    );
    // The repo-local mission identity (the rig's GIT_AUTHOR_* env would override it in the commit itself).
    expect(git(rig.boxRepo, 'config', '--local', 'user.name')).toBe('Ethos mission m1');
    expect(git(rig.boxRepo, 'status', '--porcelain')).toBe('');
    expect(git(rig.boxRepo, 'rev-parse', '--verify', 'HEAD^{commit}')).toMatch(/^[0-9a-f]{40}$/);
  });

  it('clones the remote main from a host bundle, with no origin left behind', async () => {
    rig = gitRig({ bareMain: true });
    expect(await seed(rig)).toEqual({ ok: true });
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('seed');
    expect(git(rig.boxRepo, 'rev-parse', 'HEAD')).toBe(
      git(rig.bare, 'rev-parse', 'refs/heads/main'),
    );
    expect(git(rig.boxRepo, 'remote')).toBe('');
    // The box was told no path of the remote and was given the bundle only on stdin.
    expect(JSON.stringify(rig.boxCalls)).not.toContain(rig.bare);
  });

  it.each([
    ['an init', {}],
    ['a clone', { bareMain: true }],
  ])(
    'sets a repo-local mission identity so `git commit` works in the box (%s)',
    async (_n, opts) => {
      rig = gitRig(opts);
      expect(await seed(rig)).toEqual({ ok: true });
      expect(git(rig.boxRepo, 'config', '--local', 'user.name')).toBe('Ethos mission m1');
      expect(git(rig.boxRepo, 'config', '--local', 'user.email')).toBe('mission-m1@ethos.invalid');
      writeFileSync(join(rig.boxRepo, 'work.txt'), 'x');
      git(rig.boxRepo, 'add', 'work.txt');
      expect(() => git(rig.boxRepo, 'commit', '-q', '-m', 'work')).not.toThrow();
    },
  );

  it('passes the mission id as an argv element, never through the shell', async () => {
    rig = gitRig();
    const hostile = "m1';touch pwned;'";
    const out = await seedGoalWorkspace(
      {
        host: rig.host,
        boxes: rig.boxes,
        remoteOf: async () => undefined,
        stagingDirOf: rig.stagingDirOf,
      },
      { missionId: hostile, workspaceKey: 'goal:g1' },
    );
    expect(out).toEqual({ ok: true });
    expect(git(rig.boxRepo, 'config', '--local', 'user.name')).toBe(`Ethos mission ${hostile}`);
    expect(existsSync(join(rig.boxRepo, 'pwned'))).toBe(false);
  });

  it('is idempotent: an existing /workspace/repo/.git is left alone', async () => {
    rig = gitRig({ bareMain: true });
    await seed(rig);
    writeFileSync(join(rig.boxRepo, 'work.txt'), 'in progress');
    const before = rig.boxCalls.length;
    expect(await seed(rig)).toEqual({ ok: true });
    expect(rig.boxCalls.length).toBe(before + 1);
    expect(readFileSync(join(rig.boxRepo, 'work.txt'), 'utf8')).toBe('in progress');
  });

  it('inits when the mission has no granted remote', async () => {
    rig = gitRig();
    expect(await seed(rig, { remoteOf: async () => undefined })).toEqual({ ok: true });
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(true);
  });

  it('fails closed as mission_seed_failed when the remote cannot be read, leaving no repo', async () => {
    rig = gitRig({ bareMain: true });
    rmSync(rig.bare, { recursive: true, force: true });
    const out = await seed(rig);
    expect(out).toMatchObject({ ok: false });
    expect((out as { error: string }).error).toContain('mission_seed_failed');
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(false);
  });

  it('fails closed when the box cannot take stdin, and does nothing when the mission has no box', async () => {
    rig = gitRig({ bareMain: true });
    const noStdin = {
      managerFor: async () =>
        ({
          capabilities: { stdin: false },
          exec: async () => {
            throw new Error('must not run');
          },
        }) as never,
    };
    const out = await seed(rig, { boxes: noStdin });
    expect((out as { error: string }).error).toContain('mission_seed_failed');
    expect(await seed(rig, { boxes: rig.noBox })).toEqual({ ok: true });
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(false);
  });
});

// G-MSN-WSFOLDER: with the owner's folder mounted at /workspace/repo the box's git dir is
// /workspace/.mission-git (GIT_DIR in the container env), so the host folder holds working files only.
describe('seedGoalWorkspace with a mounted workspace folder', () => {
  const mountedSeed = (r: GitRig) => seed(r, { mounted: async () => true });

  it('inits with the git dir outside the folder: files in the folder, no .git there, marker excluded', async () => {
    rig = gitRig({ mounted: true });
    mkdirSync(rig.boxRepo);
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    expect(await mountedSeed(rig)).toEqual({ ok: true });
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(false);
    expect(existsSync(join(rig.boxGitDir, 'HEAD'))).toBe(true);
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe(
      '# m1\n\nCreated by an Ethos mission.\n',
    );
    expect(rig.boxGit('log', '-1', '--format=%s')).toBe('mission m1: start');
    expect(rig.boxGit('ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md');
    expect(rig.boxGit('status', '--porcelain')).toBe('');
    expect(rig.boxGit('config', '--local', 'user.name')).toBe('Ethos mission m1');
  });

  it('clones the remote main into the folder with no .git in it and no origin', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    expect(await mountedSeed(rig)).toEqual({ ok: true });
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(false);
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('seed');
    expect(rig.boxGit('rev-parse', 'HEAD')).toBe(git(rig.bare, 'rev-parse', 'refs/heads/main'));
    expect(rig.boxGit('symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(rig.boxGit('remote')).toBe('');
    expect(rig.boxGit('config', '--local', 'user.email')).toBe('mission-m1@ethos.invalid');
  });

  it('commits land in the outside git dir, and a bundle of them leaves the folder git-free', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    await mountedSeed(rig);
    writeFileSync(join(rig.boxRepo, 'work.txt'), 'x');
    rig.boxGit('add', 'work.txt');
    rig.boxGit('checkout', '-q', '-b', 'feature');
    rig.boxGit('commit', '-q', '-m', 'work');
    const sha = rig.boxGit('rev-parse', 'HEAD');
    const out = await createBundleTransfer({
      host: rig.host,
      boxes: rig.boxes,
      stagingDirOf: rig.stagingDirOf,
    })({ missionId: 'm1', workspaceKey: 'goal:g1', branch: 'feature', sha });
    expect(out).toMatchObject({ ok: true });
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(false);
    expect(readdirSync(rig.boxRepo).sort()).toEqual(['README.md', 'work.txt']);
  });

  it('is idempotent: an existing git dir is left alone and the folder work is kept', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    await mountedSeed(rig);
    writeFileSync(join(rig.boxRepo, 'work.txt'), 'in progress');
    expect(await mountedSeed(rig)).toEqual({ ok: true });
    expect(readFileSync(join(rig.boxRepo, 'work.txt'), 'utf8')).toBe('in progress');
  });

  it('a second box over the same folder (new git dir) re-seeds without losing an untracked file', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    await mountedSeed(rig);
    writeFileSync(join(rig.boxRepo, 'notes.txt'), 'keep me');
    rmSync(rig.boxGitDir, { recursive: true, force: true });
    expect(await mountedSeed(rig)).toEqual({ ok: true });
    expect(readFileSync(join(rig.boxRepo, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(false);
  });
});
