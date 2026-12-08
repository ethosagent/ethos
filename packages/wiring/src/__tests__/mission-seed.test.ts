// Seeding the box workspace of a native mission goal (`goal:<id>`): /workspace/repo is cloned from a
// HOST bundle of the remote's main, or `git init`ed when the remote is empty; never a network clone.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
    expect(git(rig.boxRepo, 'symbolic-ref', '--short', 'HEAD')).toBe('mission/g1');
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
    // The mounted probe, then the `test -d` that finds the repo already there; nothing else runs.
    expect(rig.boxCalls.length).toBe(before + 2);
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
  // Review 6 L1: nothing says "mounted" to the seed; it reads GIT_DIR from the box's own environment.
  const mountedSeed = (r: GitRig) => seed(r);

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
    expect(rig.boxGit('symbolic-ref', '--short', 'HEAD')).toBe('mission/g1');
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

  // G-MSN-WSFOLDER, never wipe the owner's folder: a folder that already holds files the seed does not
  // account for (a done-but-unlanded goal's work, the owner's own files) fails the seed closed with
  // `seed_folder_not_empty`, and nothing is deleted. Enforcer: `MOUNTED_INIT_SCRIPT` / `MOUNTED_CLONE_SCRIPT`
  // (exit `FOLDER_NOT_EMPTY_EXIT`), mapped by `seedGoalWorkspace`.
  const files = (dir: string) => readdirSync(dir).sort();

  // (a) An empty remote and a folder with files: the folder IS the base. Nothing is pushed at seed.
  it('(a) a folder with files and an EMPTY remote commits the folder as the base, deleting nothing and pushing nothing', async () => {
    rig = gitRig({ mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    writeFileSync(join(rig.boxRepo, '.gitignore'), 'junk/\n');
    writeFileSync(join(rig.boxRepo, 'old.txt'), 'leftover');
    mkdirSync(join(rig.boxRepo, 'junk'));
    writeFileSync(join(rig.boxRepo, 'junk', 'a.log'), 'x');
    expect(await mountedSeed(rig)).toEqual({ ok: true });
    expect(files(rig.boxRepo)).toEqual(['.ethos-mission', '.gitignore', 'junk', 'old.txt']);
    expect(readFileSync(join(rig.boxRepo, 'old.txt'), 'utf8')).toBe('leftover');
    expect(readFileSync(join(rig.boxRepo, 'junk', 'a.log'), 'utf8')).toBe('x');
    expect(rig.boxGit('symbolic-ref', '--short', 'HEAD')).toBe('mission/g1');
    expect(rig.boxGit('log', '-1', '--format=%s')).toBe(
      'mission m1: base from the workspace folder',
    );
    expect(rig.boxGit('ls-tree', '-r', '--name-only', 'HEAD')).toBe('.gitignore\nold.txt');
    expect(rig.boxGit('status', '--porcelain')).toBe('');
    expect(git(rig.bare, 'for-each-ref')).toBe(''); // the first land creates main
  });

  it('(a) a folder whose files are all ignored makes the README commit as before', async () => {
    rig = gitRig({ mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.gitignore'), '*\n');
    writeFileSync(join(rig.boxRepo, 'x.txt'), 'x');
    expect(await mountedSeed(rig)).toEqual({ ok: true });
    expect(rig.boxGit('log', '-1', '--format=%s')).toBe('mission m1: start');
    expect(readFileSync(join(rig.boxRepo, 'x.txt'), 'utf8')).toBe('x');
  });

  // Review finding 2: `git add -A` on the owner's folder must not put secrets in history (it is pushed on the first
  // land). Enforcer: the default exclude list `DEFAULT_EXCLUDES`, written to `$GIT_DIR/info/exclude` by
  // `MOUNTED_INIT_HEAD`, which every git command of the mounted repo reads (so (b) and (c) agree with (a)).
  it('(a) keeps .env, keys and node_modules out of the base commit, leaves them in the folder, and reports them', async () => {
    rig = gitRig({ mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    mkdirSync(join(rig.boxRepo, 'src'));
    writeFileSync(join(rig.boxRepo, 'src', 'a.ts'), 'export {};');
    writeFileSync(join(rig.boxRepo, '.env'), 'TOKEN=secret');
    writeFileSync(join(rig.boxRepo, '.env.local'), 'TOKEN=secret');
    writeFileSync(join(rig.boxRepo, 'server.pem'), 'key');
    writeFileSync(join(rig.boxRepo, 'id_ed25519'), 'key');
    writeFileSync(join(rig.boxRepo, '.npmrc'), '//registry:_authToken=x');
    mkdirSync(join(rig.boxRepo, '.aws'));
    writeFileSync(join(rig.boxRepo, '.aws', 'credentials'), 'x');
    mkdirSync(join(rig.boxRepo, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(rig.boxRepo, 'node_modules', 'dep', 'i.js'), 'x');
    const out = await mountedSeed(rig);
    expect(out).toMatchObject({ ok: true });
    expect((out as { excluded?: string[] }).excluded?.slice().sort()).toEqual(
      ['.aws/', '.env', '.env.local', '.npmrc', 'id_ed25519', 'node_modules/', 'server.pem'].sort(),
    );
    expect(rig.boxGit('log', '-1', '--format=%s')).toBe(
      'mission m1: base from the workspace folder',
    );
    expect(rig.boxGit('ls-tree', '-r', '--name-only', 'HEAD')).toBe('src/a.ts');
    expect(readFileSync(join(rig.boxRepo, '.env'), 'utf8')).toBe('TOKEN=secret');
    expect(readFileSync(join(rig.boxRepo, 'node_modules', 'dep', 'i.js'), 'utf8')).toBe('x');
    expect(rig.boxGit('status', '--porcelain')).toBe('');
  });

  it('(b) a folder that equals the remote main plus a .env is not diverged, and the .env is reported', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    writeFileSync(join(rig.boxRepo, 'README.md'), 'seed');
    writeFileSync(join(rig.boxRepo, '.env'), 'TOKEN=secret');
    expect(await mountedSeed(rig)).toEqual({ ok: true, excluded: ['.env'] });
    expect(readFileSync(join(rig.boxRepo, '.env'), 'utf8')).toBe('TOKEN=secret');
  });

  // Review finding 5: an emptiness check followed by `reset --hard` could overwrite a file that appeared in
  // between. The populate step is `checkout`, which refuses to overwrite an untracked file. The race itself
  // cannot be timed, so the box wrapper makes the emptiness check answer "empty" while the folder holds an
  // untracked README.md that the remote main also tracks (what a file created after the check looks like).
  it('populating an empty-looking folder never overwrites an untracked file', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, 'README.md'), 'owner copy');
    const inner = (await rig.boxes.managerFor()) as unknown as {
      capabilities: unknown;
      exec: (key: string, cmd: string, o: object) => unknown;
    };
    const blind = {
      managerFor: async () =>
        ({
          capabilities: inner.capabilities,
          exec: (key: string, cmd: string, o: object) =>
            inner.exec(
              key,
              cmd.replace(
                /if test -n "\$\(find [^)]*\)"; then git reset/,
                'if false; then git reset',
              ),
              o,
            ),
        }) as never,
    };
    expect(await seed(rig, { boxes: blind })).toEqual({
      ok: false,
      error: 'mission_seed_failed: clone_failed',
    });
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('owner copy');
    expect(existsSync(rig.boxGitDir)).toBe(false);
  });

  it('(d) a folder that differs from the remote main is not seeded and nothing is deleted or overwritten', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    writeFileSync(join(rig.boxRepo, 'README.md'), 'owner version');
    writeFileSync(join(rig.boxRepo, 'notes.txt'), 'owner edit');
    const out = await mountedSeed(rig);
    const error = (out as { error: string }).error;
    expect(error).toContain('mission_seed_failed: seed_folder_diverged: ');
    expect(error).toContain('notes.txt');
    expect(error).toContain('README.md');
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('owner version');
    expect(readFileSync(join(rig.boxRepo, 'notes.txt'), 'utf8')).toBe('owner edit');
    expect(existsSync(rig.boxGitDir)).toBe(false);
  });

  /** A commit on top of the remote main holding `work.txt`, fetched into the mission's staging repo like a pushed goal. */
  function stagedEarlierGoal(r: GitRig, goalId: string): string {
    const scratch = join(r.root, 'earlier');
    execFileSync('git', ['clone', '-q', r.bare, scratch]);
    writeFileSync(join(scratch, 'work.txt'), 'earlier goal work');
    git(scratch, 'add', '.');
    git(scratch, 'commit', '-q', '-m', 'earlier goal');
    const staging = r.stagingDirOf('m1');
    mkdirSync(staging, { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', staging]);
    git(scratch, 'push', '-q', staging, `HEAD:refs/incoming/mission/${goalId}`);
    return git(scratch, 'rev-parse', 'HEAD');
  }

  it('(c) earlier unlanded work is the base: the folder equals it, it is kept, and the goal starts on top', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    const sha = stagedEarlierGoal(rig, 'g0');
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    writeFileSync(join(rig.boxRepo, 'README.md'), 'seed');
    writeFileSync(join(rig.boxRepo, 'work.txt'), 'earlier goal work');
    const out = await seed(rig, { earlierWorkOf: async () => ({ goalId: 'g0', sha }) });
    expect(out).toEqual({ ok: true });
    expect(rig.boxGit('rev-parse', 'HEAD')).toBe(sha);
    expect(rig.boxGit('symbolic-ref', '--short', 'HEAD')).toBe('mission/g1');
    expect(rig.boxGit('status', '--porcelain')).toBe('');
    expect(readFileSync(join(rig.boxRepo, 'work.txt'), 'utf8')).toBe('earlier goal work');
    expect(git(rig.bare, 'rev-parse', 'refs/heads/main')).not.toBe(sha); // nothing landed by the seed
  });

  it('(c) an EMPTY folder takes the earlier work whole', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    const sha = stagedEarlierGoal(rig, 'g0');
    expect(await seed(rig, { earlierWorkOf: async () => ({ goalId: 'g0', sha }) })).toEqual({
      ok: true,
    });
    expect(rig.boxGit('rev-parse', 'HEAD')).toBe(sha);
    expect(readFileSync(join(rig.boxRepo, 'work.txt'), 'utf8')).toBe('earlier goal work');
  });

  it('(c) earlier work already on the remote default branch is ignored (the base is the remote main)', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    const sha = stagedEarlierGoal(rig, 'g0');
    // It landed: the remote main now holds the earlier goal's commit.
    git(
      rig.bare,
      'fetch',
      '-q',
      rig.stagingDirOf('m1'),
      '+refs/incoming/mission/g0:refs/heads/main',
    );
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, 'README.md'), 'seed');
    writeFileSync(join(rig.boxRepo, 'work.txt'), 'earlier goal work');
    expect(await seed(rig, { earlierWorkOf: async () => ({ goalId: 'g0', sha }) })).toEqual({
      ok: true,
    });
    expect(rig.boxGit('rev-parse', 'HEAD')).toBe(sha);
  });

  it('(d) a folder that differs from the earlier work is not seeded: nothing deleted, non-fatal error lists the paths', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    const sha = stagedEarlierGoal(rig, 'g0');
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    writeFileSync(join(rig.boxRepo, 'README.md'), 'seed');
    writeFileSync(join(rig.boxRepo, 'work.txt'), 'earlier goal work');
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
      writeFileSync(join(rig.boxRepo, `own-${n}.txt`), n);
    const out = await seed(rig, { earlierWorkOf: async () => ({ goalId: 'g0', sha }) });
    const error = (out as { error: string }).error;
    expect(error).toMatch(/^mission_seed_failed: seed_folder_diverged: own-a\.txt/);
    expect(error.split(',').length).toBeLessThanOrEqual(5); // up to 5 paths
    expect(files(rig.boxRepo)).toHaveLength(10);
    expect(readFileSync(join(rig.boxRepo, 'own-g.txt'), 'utf8')).toBe('g');
    expect(existsSync(rig.boxGitDir)).toBe(false);
  });

  it('a folder that already equals the remote main (earlier work landed) seeds, losing nothing', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    writeFileSync(join(rig.boxRepo, 'README.md'), 'seed');
    expect(await mountedSeed(rig)).toEqual({ ok: true });
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('seed');
    expect(rig.boxGit('rev-parse', 'HEAD')).toBe(git(rig.bare, 'rev-parse', 'refs/heads/main'));
    expect(rig.boxGit('status', '--porcelain')).toBe('');
  });
});

// G-MSN-VERIFY: each mission goal's box works on its own branch `mission/<goalId>`, so the coder's
// "commit on the current branch" lands on `mission/<goalId>`, the branch the lander pushes (never `main`).
// Enforcer: `seedGoalWorkspace` (`goalBranchOf`).
describe('seedGoalWorkspace puts the goal on mission/<goalId>', () => {
  it.each([
    ['an init', { mounted: false, bareMain: false }],
    ['a clone', { mounted: false, bareMain: true }],
    ['a mounted init', { mounted: true, bareMain: false }],
    ['a mounted clone', { mounted: true, bareMain: true }],
  ])('%s', async (_n, opts) => {
    rig = gitRig(opts);
    expect(await seed(rig)).toEqual({ ok: true });
    const head = rig.boxGit('symbolic-ref', '--short', 'HEAD');
    expect(head).toBe('mission/g1');
    // The branch starts at the seed commit, and main stays where it was.
    expect(rig.boxGit('rev-parse', 'HEAD')).toBe(rig.boxGit('rev-parse', 'main'));
    if (opts.bareMain) {
      expect(rig.boxGit('rev-parse', 'HEAD')).toBe(git(rig.bare, 'rev-parse', 'refs/heads/main'));
    }
    expect(rig.boxGit('status', '--porcelain')).toBe('');
  });

  // A git dir is not a seeded goal: the goal's branch must be there (`present` checks refs/heads/mission/<id>), and a
  // seed that fails after `git init` removes its own git dir, so a retry never reads a half-made repo as done.
  it('a git dir without the goal branch is seeded, not skipped', async () => {
    rig = gitRig();
    mkdirSync(rig.boxRepo, { recursive: true });
    git(rig.boxRepo, 'init', '-q', '-b', 'main');
    writeFileSync(join(rig.boxRepo, 'old.txt'), 'x');
    git(rig.boxRepo, 'add', 'old.txt');
    git(rig.boxRepo, 'commit', '-q', '-m', 'old');
    expect(await seed(rig)).toEqual({ ok: true });
    expect(git(rig.boxRepo, 'symbolic-ref', '--short', 'HEAD')).toBe('mission/g1');
  });

  // Fails the box command that contains `needle`, runs everything else for real. `path` prefixes PATH.
  const flaky = (r: GitRig, needle: string, path?: string) => ({
    managerFor: async () => {
      const real = (await r.boxes.managerFor()) as unknown as {
        capabilities: { stdin: boolean };
        exec(k: string, c: string, o: object): Promise<unknown>;
      };
      return {
        capabilities: real.capabilities,
        exec: (k: string, c: string, o: object) => {
          if (needle !== '' && c.includes(needle)) {
            return Promise.resolve({
              chunks: (async function* () {
                yield { stream: 'exit', code: 1 };
              })(),
            });
          }
          return real.exec(k, path === undefined ? c : `PATH=${path}:$PATH ${c}`, o);
        },
      } as never;
    },
  });

  it.each([
    ['an init', { mounted: false, bareMain: false }],
    ['a clone', { mounted: false, bareMain: true }],
  ])('a failed goal-branch checkout removes the half-made git dir (%s)', async (_n, opts) => {
    rig = gitRig(opts);
    const out = await seed(rig, { boxes: flaky(rig, 'checkout') as never });
    expect((out as { error: string }).error).toContain('mission_seed_failed: branch_failed');
    expect(existsSync(join(rig.boxRepo, '.git'))).toBe(false);
    // A retry seeds for real.
    expect(await seed(rig)).toEqual({ ok: true });
    expect(git(rig.boxRepo, 'symbolic-ref', '--short', 'HEAD')).toBe('mission/g1');
  });

  it('a mounted init that fails after the first commit removes its git dir and the README it wrote', async () => {
    rig = gitRig({ mounted: true });
    const out = await seed(rig, { boxes: flaky(rig, 'checkout') as never });
    expect((out as { error: string }).error).toContain('branch_failed');
    expect(existsSync(rig.boxGitDir)).toBe(false);
    expect(existsSync(join(rig.boxRepo, 'README.md'))).toBe(false);
    expect(await seed(rig)).toEqual({ ok: true });
  });

  // `git status` that fails must refuse, not read as a clean folder (MOUNTED_CLONE_SCRIPT).
  it('a failing `git status` in a mounted clone refuses the folder instead of reading it as clean', async () => {
    rig = gitRig({ bareMain: true, mounted: true });
    mkdirSync(rig.boxRepo, { recursive: true });
    writeFileSync(join(rig.boxRepo, '.ethos-mission'), 'm1\n');
    writeFileSync(join(rig.boxRepo, 'README.md'), 'seed');
    const shim = mkdtempSync(join(tmpdir(), 'git-shim-'));
    const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(shim, 'git'),
      `#!/bin/sh\n[ "$1" = status ] && exit 128\nexec ${realGit} "$@"\n`,
    );
    chmodSync(join(shim, 'git'), 0o755);
    try {
      const out = await seed(rig, { boxes: flaky(rig, '', shim) as never });
      expect((out as { error: string }).error).toContain('seed_folder_diverged');
      expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('seed');
      expect(existsSync(rig.boxGitDir)).toBe(false);
    } finally {
      rmSync(shim, { recursive: true, force: true });
    }
  });

  it('a goal id that is not a plain branch name fails closed', async () => {
    rig = gitRig();
    const out = await seedGoalWorkspace(
      {
        host: rig.host,
        boxes: rig.boxes,
        remoteOf: async () => rig.bare,
        stagingDirOf: rig.stagingDirOf,
      },
      { missionId: 'm1', workspaceKey: 'goal:bad id;x' },
    );
    expect((out as { error: string }).error).toContain('mission_seed_failed');
  });
});
