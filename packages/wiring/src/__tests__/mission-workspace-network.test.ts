// G-MSN-WSNET (ADR 0017): `createMissionWorkspaceMounts().networkOpenFor` is execution-docker-box's
// `ownerOpenNetwork`. It answers true only for a goal box of a mission whose charter reads `open` (the default
// when `workspace.network` is absent); `none`, other missions' boxes, non-mission goals and chat turns get false.
import type { SandboxSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionWorkspaceMounts } from '../mission-workspace-folder';

const spec = (workspaceKey: string): SandboxSpec =>
  ({ workspaceKey, template: 't', cpu: 1, memoryMb: 512, tags: {} }) as unknown as SandboxSpec;

const networks: Record<string, 'none' | 'open' | undefined> = {};
const asked: string[] = [];
const bound = () => {
  const m = createMissionWorkspaceMounts({ stateDir: '/nonexistent-state' });
  m.bind({
    // goal:g1 and goal:g2 belong to missions m-g1 and m-g2; goal:plain is a goal of no mission.
    missionOfGoalKey: (key) => {
      const g = /^goal:(g\d)/.exec(key)?.[1];
      return g === undefined ? null : { missionId: `m-${g}`, goalId: g };
    },
    workspaceFolderOf: async () => undefined,
    workspaceNetworkOf: async (missionId) => {
      asked.push(missionId);
      return networks[missionId];
    },
  });
  return m;
};

describe('createMissionWorkspaceMounts: networkOpenFor', () => {
  it('is false before the mission runtime is bound', async () => {
    const m = createMissionWorkspaceMounts({ stateDir: '/nonexistent-state' });
    expect(await m.networkOpenFor(spec('goal:g1'))).toBe(false);
  });

  it('is true for a goal box of a mission whose network is open, and for one that says nothing (the default)', async () => {
    networks['m-g1'] = 'open';
    networks['m-g2'] = undefined;
    const m = bound();
    expect(await m.networkOpenFor(spec('goal:g1'))).toBe(true);
    expect(await m.networkOpenFor(spec('goal:g2'))).toBe(true);
  });

  it('is false for a mission that sets network: none', async () => {
    networks['m-g1'] = 'none';
    expect(await bound().networkOpenFor(spec('goal:g1'))).toBe(false);
  });

  it('is decided per mission: one mission open does not open another, and nothing else is asked', async () => {
    networks['m-g1'] = 'open';
    networks['m-g2'] = 'none';
    asked.length = 0;
    const m = bound();
    expect(await m.networkOpenFor(spec('goal:g2'))).toBe(false);
    expect(await m.networkOpenFor(spec('goal:g1'))).toBe(true);
    expect(asked).toEqual(['m-g2', 'm-g1']);
  });

  it('is false for a box that is not a mission goal: a chat turn, a job, a goal of no mission', async () => {
    networks['m-g1'] = 'open';
    asked.length = 0;
    const m = bound();
    for (const key of ['session:abc', 'job:j1', 'goal:plain', 'cli:default'])
      expect(await m.networkOpenFor(spec(key))).toBe(false);
    expect(asked).toEqual([]);
  });

  it('is false when the charter cannot be read (it fails closed)', async () => {
    const m = createMissionWorkspaceMounts({ stateDir: '/nonexistent-state' });
    m.bind({
      missionOfGoalKey: () => ({ missionId: 'm1', goalId: 'g1' }),
      workspaceFolderOf: async () => undefined,
      workspaceNetworkOf: async () => {
        throw new Error('charter store down');
      },
    });
    expect(await m.networkOpenFor(spec('goal:g1'))).toBe(false);
  });
});
