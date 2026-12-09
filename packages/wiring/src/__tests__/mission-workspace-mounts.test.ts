// G-MSN-WSFOLDER at box creation: `createMissionWorkspaceMounts().mountFor` is execution-docker-box's
// `workspaceMount`. It answers for a mission goal's box only, vets the folder AGAIN at that moment
// (`claim: true`, so the folder and its marker exist before docker binds it) and throws on a refusal.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxSpec } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMissionWorkspaceMounts, MISSION_MARKER } from '../mission-workspace-folder';

let root: string;
let home: string;
let stateDir: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ethos-mounts-')));
  home = join(root, 'home');
  stateDir = join(root, 'state');
  mkdirSync(home);
  mkdirSync(stateDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const spec = (workspaceKey: string): SandboxSpec =>
  ({ workspaceKey, template: 't', cpu: 1, memoryMb: 512, tags: {} }) as unknown as SandboxSpec;

const folders: Record<string, string | undefined> = {};
const bound = () => {
  const m = createMissionWorkspaceMounts({ stateDir, home, verifyRoot: join(root, 'verify') });
  m.bind({
    missionOfGoalKey: (key) => {
      const g = /^goal:(g\d)/.exec(key)?.[1];
      return g === undefined ? null : { missionId: `m-${g}`, goalId: g };
    },
    workspaceFolderOf: async (missionId) => {
      const folder = folders[missionId];
      return folder === undefined ? undefined : { folder };
    },
    workspaceNetworkOf: async () => undefined,
    networkRestrictionOf: async () => undefined,
  });
  return m;
};

describe('createMissionWorkspaceMounts', () => {
  beforeEach(() => {
    for (const k of Object.keys(folders)) delete folders[k];
  });

  it('answers undefined before the mission runtime is bound, and for a box that is not a mission goal', async () => {
    const m = createMissionWorkspaceMounts({ stateDir, home });
    expect(await m.mountFor(spec('goal:g1'))).toBeUndefined();
    folders['m-g1'] = '~/work';
    const b = bound();
    expect(await b.mountFor(spec('session:abc'))).toBeUndefined();
    expect(await b.mountFor(spec('job:j1'))).toBeUndefined();
  });

  it('answers undefined for a mission with no workspace folder', async () => {
    expect(await bound().mountFor(spec('goal:g1'))).toBeUndefined();
  });

  it('claims the folder at creation: created 0700 with the marker, the realpath handed to docker', async () => {
    folders['m-g1'] = '~/work/auth';
    const out = await bound().mountFor(spec('goal:g1'));
    expect(out).toEqual({ hostPath: join(home, 'work', 'auth') });
    expect(readFileSync(join(home, 'work', 'auth', MISSION_MARKER), 'utf8').trim()).toBe('m-g1');
  });

  it('vets again on every create: a folder swapped for a symlink after the preflight is refused', async () => {
    folders['m-g1'] = '~/work';
    const m = bound();
    mkdirSync(join(home, 'elsewhere'));
    symlinkSync(join(home, 'elsewhere'), join(home, 'work'));
    await expect(m.mountFor(spec('goal:g1'))).rejects.toThrow(/workspace_folder_symlink/);
    expect(existsSync(join(home, 'elsewhere', MISSION_MARKER))).toBe(false);
  });

  it('refuses a folder another mission already owns', async () => {
    folders['m-g1'] = '~/shared';
    folders['m-g2'] = '~/shared';
    const m = bound();
    await m.mountFor(spec('goal:g1'));
    await expect(m.mountFor(spec('goal:g2'))).rejects.toThrow(/workspace_folder_marker_mismatch/);
  });

  it('a restore asks with claim: false: it vets and answers the path but creates nothing', async () => {
    folders['m-g1'] = '~/work/fresh';
    const out = await bound().mountFor(spec('goal:g1'), { claim: false });
    expect(out).toEqual({ hostPath: join(home, 'work', 'fresh') });
    expect(existsSync(join(home, 'work'))).toBe(false);
  });

  it('refuses a hidden folder under home at creation', async () => {
    folders['m-g1'] = '~/.config/git';
    await expect(bound().mountFor(spec('goal:g1'))).rejects.toThrow(/workspace_folder_hidden/);
  });

  it('refuses a folder inside the state dir', async () => {
    folders['m-g1'] = join(stateDir, 'x');
    await expect(bound().mountFor(spec('goal:g1'))).rejects.toThrow(/workspace_folder_state_dir/);
  });
});
