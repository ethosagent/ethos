// G-MSN-WSFOLDER: the one mount a box can have is the owner's vetted workspace folder, as ONE
// `--mount` with the resolved path at /workspace/repo, and the box's git dir stays outside it.
import { describe, expect, it } from 'vitest';
import { providerWith, specOf } from './helpers';

const MOUNT = [
  '--mount',
  'type=bind,source=/Users/me/ethos-work/m1,target=/workspace/repo',
  '-e',
  'GIT_DIR=/workspace/.mission-git',
  '-e',
  'GIT_WORK_TREE=/workspace/repo',
];

describe('workspace folder mount', () => {
  it('adds exactly one --mount of the resolved path, and the git env, when a folder resolves', async () => {
    const asked: string[] = [];
    const { provider, calls } = providerWith(undefined, {
      workspaceMount: async (spec) => {
        asked.push(spec.workspaceKey);
        return { hostPath: '/Users/me/ethos-work/m1' };
      },
    });
    await provider.create(specOf());
    const argv = calls[0]?.args ?? [];
    expect(asked).toEqual(['ws1']);
    expect(argv.filter((a) => a === '--mount')).toHaveLength(1);
    expect(argv.filter((a) => a === '-v' || a === '--volume')).toEqual([]);
    const at = argv.indexOf('--mount');
    expect(argv.slice(at, at + MOUNT.length)).toEqual(MOUNT);
    for (const banned of ['--privileged', '--cap-add', '--volumes-from', '--pid', '--ipc'])
      expect(argv).not.toContain(banned);
    expect(argv.join(' ')).not.toMatch(/docker\.sock/);
    expect(argv.slice(argv.indexOf('--cap-drop'), argv.indexOf('--cap-drop') + 2)).toEqual([
      '--cap-drop',
      'ALL',
    ]);
  });

  it('adds no mount and no git env when no folder resolves', async () => {
    const { provider, calls } = providerWith(undefined, {
      workspaceMount: async () => undefined,
    });
    await provider.create(specOf());
    expect((calls[0]?.args ?? []).join(' ')).not.toMatch(/--mount|GIT_DIR|GIT_WORK_TREE/);
  });

  it('does not run docker when the resolver refuses (the vet is enforced again at creation)', async () => {
    const { provider, calls } = providerWith(undefined, {
      workspaceMount: async () => {
        throw new Error('workspace_folder_symlink: /x is a symlink');
      },
    });
    await expect(provider.create(specOf())).rejects.toThrow(/workspace_folder_symlink/);
    expect(calls).toEqual([]);
  });
});
