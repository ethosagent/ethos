// Review findings 2 and 5 of the seed of a mounted workspace folder (`seedGoalWorkspace`).
// Finding 2: `git add -A` on the owner's folder must not put secrets in history (the first land pushes it).
// Enforcer: `DEFAULT_EXCLUDES`, written to `$GIT_DIR/info/exclude` by `MOUNTED_INIT_HEAD`, which every git
// command of the mounted repo reads, so the (b) and (c) folder checks agree with (a).
// Finding 5: the empty-folder populate step is `checkout`, never `reset --hard` (`MOUNTED_CLONE_SCRIPT`).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seedGoalWorkspace } from '../mission-git-transfer';
import { type GitRig, gitRig } from './mission-git-rig';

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

describe('the mounted-folder seed keeps secrets out of the repo', () => {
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
    const out = await seed(rig);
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
    expect(await seed(rig)).toEqual({ ok: true, excluded: ['.env'] });
    expect(readFileSync(join(rig.boxRepo, '.env'), 'utf8')).toBe('TOKEN=secret');
  });
});

describe('the mounted-folder populate step never overwrites a file', () => {
  // The race itself cannot be timed, so the box wrapper makes the emptiness check answer "empty" while the folder
  // holds an untracked README.md that the remote main also tracks (what a file created after the check looks like).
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
});
