// Host-side git for the mission repo (docs: G-MSN-GITHOST, G-MSN-GITREPO). The fake spawn records
// every host process; the fake box records every in-box exec. Nothing touches a real repo here: the
// real-repo proof is mission-git-host-e2e.test.ts.
import { describe, expect, it } from 'vitest';
import { createHostGitExec, createMissionGitExec, type HostSpawn } from '../mission-host-git';

const REMOTE = '/srv/repos/app.git';
const STAGING = '/state/missions/m1/push-staging.git';
const SHA = 'a'.repeat(40);
/** The verify root: OUTSIDE every state dir (H1), so the check sandbox may bind a checkout. */
const VROOT = '/cache/ethos/mission-verify/h1';

interface Spawned {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  shell: unknown;
}

function rig(remote: string | null = REMOTE) {
  const spawned: Spawned[] = [];
  const spawn: HostSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, env: opts.env, shell: opts.shell });
    const handlers: Record<string, (v: never) => void> = {};
    queueMicrotask(() => handlers.close?.(0 as never));
    return {
      stdin: { write: () => undefined, end: () => undefined, on: () => undefined },
      stdout: { on: () => undefined },
      stderr: { on: () => undefined },
      on: (e: string, f: (v: never) => void) => {
        handlers[e] = f;
      },
      kill: () => undefined,
    } as never;
  };
  const host = createHostGitExec({
    spawn,
    bin: '/usr/bin/git',
    path: '/usr/bin:/bin',
    home: '/state/git-home',
    remoteOf: async (id) => (id === 'm1' ? (remote ?? undefined) : undefined),
    stagingDirOf: (id) => `/state/missions/${id}/push-staging.git`,
    verifyRoot: VROOT,
  });
  return { host, spawned };
}

describe('createHostGitExec', () => {
  it('spawns the resolved git with argv unchanged, no shell, and an env of exactly five keys', async () => {
    const { host, spawned } = rig();
    const argv = ['--git-dir', REMOTE, 'rev-parse', '--verify', 'refs/heads/feat/x^{commit}'];
    expect(await host('m1', argv)).toMatchObject({ code: 0 });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.cmd).toBe('/usr/bin/git');
    expect(spawned[0]?.args).toEqual(argv);
    expect(spawned[0]?.shell).toBe(false);
    expect(spawned[0]?.env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/state/git-home',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    });
  });

  it('allows exactly the mission-git subcommands, on the granted remote or the staging repo', async () => {
    const { host, spawned } = rig();
    const allowed: string[][] = [
      ['--git-dir', REMOTE, 'rev-parse', '--verify', 'refs/heads/main^{commit}'],
      ['--git-dir', REMOTE, 'symbolic-ref', '--short', 'HEAD'],
      ['--git-dir', REMOTE, 'merge-base', '--is-ancestor', SHA, SHA],
      ['--git-dir', REMOTE, 'for-each-ref', '--format=%(objectname)', 'refs/heads/feat/x'],
      ['--git-dir', REMOTE, 'notes', '--ref=ci', 'show', SHA],
      ['--git-dir', REMOTE, 'notes', '--ref=ci-log', 'show', SHA],
      ['--git-dir', REMOTE, 'update-ref', 'refs/heads/main', SHA, SHA],
      ['--git-dir', REMOTE, 'update-ref', '-d', 'refs/heads/feat/x', SHA],
      [
        '--git-dir',
        REMOTE,
        'update-ref',
        '--create-reflog',
        '-m',
        'ethos undo act1',
        'refs/heads/main',
        SHA,
        SHA,
      ],
      [
        '--git-dir',
        REMOTE,
        'bundle',
        'create',
        '/state/missions/m1/seed.bundle',
        'refs/heads/main',
      ],
      ['--git-dir', STAGING, 'init', '--bare'],
      [
        '--git-dir',
        STAGING,
        '-c',
        'transfer.fsckObjects=true',
        'fetch',
        '/state/missions/m1/incoming/x.bundle',
        '+refs/heads/feat/x:refs/incoming/feat/x',
      ],
      ['--git-dir', STAGING, 'rev-parse', '--verify', 'refs/incoming/feat/x^{commit}'],
      // The lander's staged-sha check, and the seed's pin + bundle of an earlier goal's checked commit.
      ['--git-dir', STAGING, 'cat-file', '-e', `${SHA}^{commit}`],
      ['--git-dir', STAGING, 'update-ref', 'refs/checked/g1', SHA],
      [
        '--git-dir',
        STAGING,
        'bundle',
        'create',
        '/state/missions/m1/base-g1.bundle',
        'refs/checked/g1',
      ],
      [
        '--git-dir',
        STAGING,
        'push',
        '--force-with-lease=refs/heads/feat/x:',
        REMOTE,
        `${SHA}:refs/heads/feat/x`,
      ],
    ];
    for (const argv of allowed) {
      expect(await host('m1', argv), argv.join(' ')).toMatchObject({ code: 0 });
    }
    expect(spawned).toHaveLength(allowed.length);
  });

  it('refuses everything else without spawning', async () => {
    const { host, spawned } = rig();
    const refused: string[][] = [
      [],
      ['rev-parse', 'HEAD'],
      ['--git-dir', '/srv/repos/other.git', 'rev-parse', '--verify', 'refs/heads/main'],
      ['--git-dir', `${REMOTE}/../x.git`, 'rev-parse', '--verify', 'refs/heads/main'],
      ['--git-dir', REMOTE, 'config', 'core.hooksPath', '/tmp/evil'],
      ['--git-dir', REMOTE, 'config', '--get', 'user.name'],
      ['--git-dir', REMOTE, 'gc'],
      ['--git-dir', REMOTE, 'hook', 'run', 'post-receive'],
      ['--git-dir', REMOTE, 'notes', '--ref=ci', 'add', '-m', 'green', SHA],
      ['--git-dir', REMOTE, 'notes', '--ref=other', 'show', SHA],
      ['--git-dir', REMOTE, 'notes', '--ref=ci-log', 'add', '-m', 'x', SHA],
      ['--git-dir', REMOTE, 'notes', '--ref=ci-log', 'show', 'HEAD'],
      ['--git-dir', REMOTE, '-c', 'core.hooksPath=/tmp/evil', 'rev-parse', '--verify', 'HEAD'],
      ['-c', 'core.hooksPath=/tmp/evil', '--git-dir', REMOTE, 'rev-parse', '--verify', 'HEAD'],
      ['--git-dir', REMOTE, 'update-ref', 'refs/notes/ci', SHA],
      ['--git-dir', REMOTE, 'update-ref', 'refs/heads/--x', SHA],
      ['--git-dir', REMOTE, 'push', REMOTE, `${SHA}:refs/heads/x`],
      ['--git-dir', REMOTE, 'bundle', 'create', '/etc/passwd', 'refs/heads/main'],
      ['--git-dir', REMOTE, 'bundle', 'create', '/state/missions/m2/x.bundle', 'refs/heads/main'],
      ['--git-dir', REMOTE, 'fetch', '/tmp/x', 'refs/heads/a:refs/heads/a'],
      ['--git-dir', STAGING, 'init', '--bare', '/etc'],
      ['--git-dir', STAGING, 'cat-file', '-p', SHA],
      ['--git-dir', STAGING, 'cat-file', '-e', 'HEAD^{commit}'],
      ['--git-dir', STAGING, 'update-ref', 'refs/heads/main', SHA],
      ['--git-dir', STAGING, 'update-ref', 'refs/checked/g1', SHA, SHA],
      ['--git-dir', STAGING, 'update-ref', 'refs/checked/../x', SHA],
      ['--git-dir', STAGING, 'bundle', 'create', '/etc/x.bundle', 'refs/checked/g1'],
      ['--git-dir', STAGING, 'bundle', 'create', '/state/missions/m1/x.bundle', 'refs/heads/main'],
      ['--git-dir', STAGING, 'push', '--force', REMOTE, `${SHA}:refs/heads/x`],
      [
        '--git-dir',
        STAGING,
        'push',
        '--force-with-lease=refs/heads/x:',
        'https://x/y.git',
        `${SHA}:refs/heads/x`,
      ],
      [
        '--git-dir',
        STAGING,
        'push',
        '--force-with-lease=refs/heads/x:',
        '/srv/repos/other.git',
        `${SHA}:refs/heads/x`,
      ],
      [
        '--git-dir',
        STAGING,
        'push',
        '--force-with-lease=refs/heads/x:',
        REMOTE,
        `${SHA}:refs/heads/main`,
      ],
      ['--git-dir', STAGING, 'fetch', 'https://x/y.git', '+refs/heads/x:refs/incoming/x'],
      [
        '--git-dir',
        STAGING,
        'fetch',
        '/state/missions/m1/../m2/x.bundle',
        '+refs/heads/x:refs/incoming/x',
      ],
    ];
    for (const argv of refused) {
      expect(await host('m1', argv), argv.join(' ')).toMatchObject({ code: 126 });
    }
    expect(spawned).toEqual([]);
  });

  it('refuses an empty mission id, an unknown mission and a mission with no granted remote', async () => {
    const { host, spawned } = rig();
    const argv = ['--git-dir', REMOTE, 'rev-parse', '--verify', 'refs/heads/main'];
    expect(await host('', argv)).toMatchObject({ code: 126, stderr: 'mission_unknown' });
    expect(await host('m2', argv)).toMatchObject({ code: 126 });
    const none = rig(null);
    expect(await none.host('m1', argv)).toMatchObject({ code: 126, stderr: 'no_granted_remote' });
    // The staging repo needs no grant: init works for a mission with no remote.
    expect(await none.host('m1', ['--git-dir', STAGING, 'init', '--bare'])).toMatchObject({
      code: 0,
    });
    expect(spawned).toEqual([]);
    expect(none.spawned).toHaveLength(1);
  });

  it('refuses a mission id that could escape the state directory', async () => {
    const { host, spawned } = rig();
    expect(
      await host('../x', ['--git-dir', '/state/missions/../x/push-staging.git', 'init', '--bare']),
    ).toMatchObject({ code: 126 });
    expect(spawned).toEqual([]);
  });
});

describe('createHostGitExec verify commands (G-MSN-VERIFY, G-MSN-GITHOST)', () => {
  const D = `${VROOT}/m1/g1`;
  const GD = `${D}/.git`;
  const init = ['--git-dir', GD, 'init'];
  const fetch = ['--git-dir', GD, 'fetch', STAGING, 'refs/incoming/feat/x'];
  const checkout = ['--git-dir', GD, '--work-tree', D, 'checkout', '-q', '-f', '--detach', SHA];

  it('accepts exactly the three commands under that goal verify dir', async () => {
    const { host, spawned } = rig();
    for (const argv of [init, fetch, checkout]) {
      expect(await host('m1', argv), argv.join(' ')).toMatchObject({ code: 0 });
    }
    expect(spawned.map((s) => s.args)).toEqual([init, fetch, checkout]);
  });

  it('accepts read-tree <40-hex sha> as the fourth command and nothing shaped like it', async () => {
    const { host, spawned } = rig();
    const readTree = ['--git-dir', GD, 'read-tree', SHA];
    expect(await host('m1', readTree)).toMatchObject({ code: 0 });
    expect(spawned.map((s) => s.args)).toEqual([readTree]);

    const refused: string[][] = [
      ['--git-dir', GD, 'read-tree', '-u', SHA],
      ['--git-dir', GD, 'read-tree', '-m', SHA],
      ['--git-dir', GD, 'read-tree', '--reset', SHA],
      ['--git-dir', GD, 'read-tree', SHA, SHA],
      ['--git-dir', GD, 'read-tree', 'main'],
      ['--git-dir', GD, 'read-tree', SHA.slice(0, 39)],
      ['--git-dir', GD, 'read-tree', SHA.toUpperCase()],
      ['--git-dir', GD, 'read-tree'],
      ['--git-dir', GD, '--work-tree', D, 'read-tree', SHA],
      ['--git-dir', GD, '-c', 'core.hooksPath=/tmp/evil', 'read-tree', SHA],
      ['--git-dir', `${VROOT}/m2/g1/.git`, 'read-tree', SHA],
    ];
    for (const argv of refused) {
      expect(await host('m1', argv), argv.join(' ')).toMatchObject({ code: 126 });
    }
    expect(spawned).toHaveLength(1);
  });

  it('refuses another goal dir shape, escapes, -c, other sources and other forms', async () => {
    const { host, spawned } = rig();
    const swap = (argv: string[], from: string, to: string) =>
      argv.map((a) => (a === from ? to : a));
    const refused: string[][] = [
      swap(init, GD, `${VROOT}/m2/g1/.git`),
      swap(init, GD, `${VROOT}/m1/../push-staging.git/.git`),
      swap(init, GD, `${VROOT}/m1/g1/sub/.git`),
      swap(init, GD, `${VROOT}/m1/g1/.git/x`),
      swap(init, GD, `${VROOT}/m1//.git`),
      swap(init, GD, `${VROOT}/g1/.git`),
      // The old location (inside the state dir) is no longer a verify dir.
      swap(init, GD, '/state/missions/m1/verify/g1/.git'),
      swap(init, GD, '/cache/ethos/mission-verify/other/m1/g1/.git'),
      [...init, '--bare'],
      swap(fetch, STAGING, REMOTE),
      swap(fetch, STAGING, 'https://x/y.git'),
      swap(fetch, 'refs/incoming/feat/x', '+refs/heads/x:refs/heads/x'),
      swap(fetch, 'refs/incoming/feat/x', 'refs/incoming/../x'),
      ['--git-dir', GD, '-c', 'core.hooksPath=/tmp/evil', 'fetch', STAGING, 'refs/incoming/x'],
      swap(checkout, D, `${VROOT}/m1/g2`),
      swap(checkout, '--detach', '-b'),
      swap(checkout, SHA, 'main'),
      [...checkout, '--', 'x'],
      ['--git-dir', GD, '--work-tree', D, 'reset', '--hard', SHA],
      ['--git-dir', GD, 'rev-parse', 'HEAD'],
      ['--git-dir', GD, 'config', 'core.hooksPath', '/tmp/evil'],
    ];
    for (const argv of refused) {
      expect(await host('m1', argv), argv.join(' ')).toMatchObject({ code: 126 });
    }
    expect(spawned).toEqual([]);
  });
});

describe('createMissionGitExec', () => {
  function rigGit() {
    const hostCalls: Array<{ id: string; argv: readonly string[] }> = [];
    const boxCalls: Array<{ key: string; cmd: string; cwd?: string }> = [];
    const exec = createMissionGitExec({
      host: async (id, argv) => {
        hostCalls.push({ id, argv });
        return { code: 0, stdout: 'host', stderr: '' };
      },
      boxes: {
        managerFor: async () =>
          ({
            capabilities: { stdin: true },
            exec: async (key: string, cmd: string, o: { cwd?: string }) => {
              boxCalls.push({ key, cmd, ...(o.cwd !== undefined ? { cwd: o.cwd } : {}) });
              return {
                chunks: (async function* () {
                  yield { stream: 'stdout', data: 'box' };
                  yield { stream: 'exit', code: 0 };
                })(),
              };
            },
          }) as never,
      },
    });
    return { exec, hostCalls, boxCalls };
  }

  it('sends where:remote to the host and never to the box', async () => {
    const { exec, hostCalls, boxCalls } = rigGit();
    const argv = ['--git-dir', REMOTE, 'for-each-ref', 'refs/heads/x'];
    const r = await exec(argv, { cwd: REMOTE, missionId: 'm1', where: 'remote' });
    expect(r.stdout).toBe('host');
    expect(hostCalls).toEqual([{ id: 'm1', argv }]);
    expect(boxCalls).toEqual([]);
  });

  it('runs worktree git in the box of the calling session, in /workspace/repo', async () => {
    const { exec, hostCalls, boxCalls } = rigGit();
    const r = await exec(['rev-parse', 'HEAD'], {
      cwd: '/Users/me/host/dir',
      missionId: 'm1',
      where: 'worktree',
      workspaceKey: 'goal:g1',
    });
    expect(r.stdout).toBe('box');
    expect(hostCalls).toEqual([]);
    expect(boxCalls).toHaveLength(1);
    expect(boxCalls[0]).toMatchObject({ key: 'goal:g1', cwd: '/workspace/repo' });
    expect(boxCalls[0]?.cmd).toBe("'git' 'rev-parse' 'HEAD'");
    expect(boxCalls[0]?.cmd).not.toContain('/Users/me');
  });

  it('refuses an empty mission id and a worktree call with no workspace key', async () => {
    const { exec, hostCalls, boxCalls } = rigGit();
    expect(
      await exec(['x'], { cwd: '', missionId: '', where: 'worktree', workspaceKey: 'k' }),
    ).toMatchObject({ code: 126 });
    expect(await exec(['x'], { cwd: '', missionId: '', where: 'remote' })).toMatchObject({
      code: 126,
    });
    expect(await exec(['x'], { cwd: '', missionId: 'm1', where: 'worktree' })).toMatchObject({
      code: 126,
    });
    expect(hostCalls).toEqual([]);
    expect(boxCalls).toEqual([]);
  });
});
