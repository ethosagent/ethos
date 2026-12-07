// H1 (G-MSN-VERIFY): the verify checkout must be a directory the REAL check sandbox may bind-mount.
// `vetBindMountSource` (extensions/execution-docker/src/mount-vet.ts, the vet DockerCheckSandbox
// runs on a workspace) refuses anything inside the ethos home, so the verify root lives in the OS
// cache dir, derived from the state dir. No docker is needed: only the vet runs.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenMountError, vetBindMountSource } from '@ethosagent/execution-docker';
import { afterEach, describe, expect, it } from 'vitest';
import { createBundleTransfer } from '../mission-git-transfer';
import {
  createMaterializer,
  verifyCacheBase,
  verifyDirOf,
  verifyRootOf,
} from '../mission-verify-workspace';
import { type GitRig, git, gitRig } from './mission-git-rig';

let rig: GitRig;
afterEach(() => rig.dispose());

describe('the verify root is outside every state dir (H1)', () => {
  it('a materialized checkout passes the real bind-mount vet; the old state-dir location is refused', async () => {
    rig = gitRig();
    git(rig.root, 'init', '-q', '-b', 'feat/x', rig.boxRepo);
    git(rig.boxRepo, 'commit', '-q', '--allow-empty', '-m', 'feat');
    const bundleOf = createBundleTransfer({
      host: rig.host,
      boxes: rig.boxes,
      stagingDirOf: rig.stagingDirOf,
    });
    const made = await createMaterializer({
      host: rig.host,
      boxes: rig.boxes,
      stagingDirOf: rig.stagingDirOf,
      verifyRoot: rig.verifyRoot,
      bundleOf,
    })({ missionId: 'm1', goalId: 'g1' });
    expect(made).toMatchObject({ ok: true });
    const dir = verifyDirOf(rig.verifyRoot, 'm1', 'g1');
    expect(existsSync(dir)).toBe(true);
    expect(() => vetBindMountSource(dir, { ethosHome: rig.stateDir })).not.toThrow();

    const old = join(rig.stateDir, 'missions', 'm1', 'verify', 'g1');
    expect(() => vetBindMountSource(old, { ethosHome: rig.stateDir })).toThrow(ForbiddenMountError);
  });

  it('verifyRootOf is per state dir and never inside it', () => {
    const base = '/Users/u/Library/Caches';
    const a = verifyRootOf('/Users/u/.ethos', base);
    const b = verifyRootOf('/Users/u/.ethos-2', base);
    expect(a).not.toBe(b);
    expect(a.startsWith(`${base}/ethos/mission-verify/`)).toBe(true);
    expect(verifyRootOf('/Users/u/.ethos', base)).toBe(a);
    expect(a.startsWith('/Users/u/.ethos/')).toBe(false);
  });

  it.each([
    ['darwin', { HOME: '/Users/u' }, '/Users/u/Library/Caches'],
    ['linux', { HOME: '/home/u' }, '/home/u/.cache'],
    ['linux', { HOME: '/home/u', XDG_CACHE_HOME: '/xdg' }, '/xdg'],
    ['linux', { HOME: '/home/u', XDG_CACHE_HOME: 'relative' }, '/home/u/.cache'],
    ['win32', { HOME: 'C:/u', LOCALAPPDATA: 'C:/u/AppData/Local' }, 'C:/u/AppData/Local'],
    ['win32', { HOME: 'C:/u', LOCALAPPDATA: 'relative\\Local' }, 'C:/u/.cache'],
  ] as const)('the cache base on %s with %j is %s', (platform, env, want) => {
    expect(verifyCacheBase({ platform, home: env.HOME, env })).toBe(want);
  });
});
