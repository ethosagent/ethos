// Seeding the box workspace of a native mission goal (`goal:<id>`): /workspace/repo is cloned from a
// HOST bundle of the remote's main, or `git init`ed when the remote is empty; never a network clone.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seedGoalWorkspace } from '../mission-git-transfer';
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
