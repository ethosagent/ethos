// Finding 13 (live run auth-flow-local): a failed goal's uncommitted files stayed in the mission's own mounted folder,
// so every later seed refused `seed_folder_diverged` forever. Under YOLO the seed now moves that goal's leftovers out
// to `<stateDir>/missions/<id>/stranded/<goal>-<time>/` (same relative paths, never deleted), restores the base's
// tracked files the move took, and seeds. A folder without this mission's marker, a file changed outside the failed
// goal's run, and standard mode are left alone. Enforcers: `strandLeftoverFiles` and
// `MissionWorkspaceMounts.strandLeftovers` (mission-workspace-folder.ts), `seedGoalWorkspace` (mission-git-transfer.ts).

import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seedGoalWorkspace } from '../mission-git-transfer';
import {
  createMissionWorkspaceMounts,
  type StrandWindow,
  strandLeftoverFiles,
  strandWindowOf,
} from '../mission-workspace-folder';
import { type GitRig, gitRig } from './mission-git-rig';

let rig: GitRig;
afterEach(() => rig.dispose());

const NOW = Date.now();
/** The failed goal ran in the last hour. */
const WINDOWS: StrandWindow[] = [{ goalId: 'g-failed', fromMs: NOW - 3_600_000, toMs: NOW }];

/** A mounted rig whose folder holds the remote main's README plus a failed goal's writes. */
function folderWithLeftovers(marker = 'm1'): GitRig {
  const r = gitRig({ bareMain: true, mounted: true });
  mkdirSync(join(r.boxRepo, 'src', 'auth'), { recursive: true });
  writeFileSync(join(r.boxRepo, '.ethos-mission'), `${marker}\n`);
  writeFileSync(join(r.boxRepo, 'README.md'), 'changed by the failed goal');
  writeFileSync(join(r.boxRepo, 'src', 'auth', 'session.ts'), 'export {}');
  return r;
}

function seedWith(r: GitRig, windows: StrandWindow[], backupRoot: string) {
  return seedGoalWorkspace(
    {
      host: r.host,
      boxes: r.boxes,
      remoteOf: async () => r.bare,
      stagingDirOf: r.stagingDirOf,
      strandLeftovers: async (missionId, entries) => {
        const out = strandLeftoverFiles({
          folder: r.boxRepo,
          missionId,
          backupRoot,
          windows,
          entries,
          now: () => NOW,
        });
        return out === null || out.moved.length === 0
          ? null
          : { moved: out.moved.length, dir: out.dir };
      },
    },
    { missionId: 'm1', workspaceKey: 'goal:g2' },
  );
}

describe("a failed goal's leftovers in the mission's own folder (finding 13)", () => {
  it('are moved to the stranded backup with their relative paths, and the next seed succeeds', async () => {
    rig = folderWithLeftovers();
    const backupRoot = join(rig.root, 'state', 'missions', 'm1', 'stranded');
    expect(await seedWith(rig, WINDOWS, backupRoot)).toEqual({ ok: true });
    const dir = join(backupRoot, `g-failed-${new Date(NOW).toISOString().replace(/[:.]/g, '-')}`);
    expect(readFileSync(join(dir, 'src', 'auth', 'session.ts'), 'utf8')).toBe('export {}');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('changed by the failed goal');
    // The folder is the base again: the tracked README is restored, the untracked file is gone from it.
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('seed');
    expect(existsSync(join(rig.boxRepo, 'src', 'auth', 'session.ts'))).toBe(false);
    expect(existsSync(join(rig.boxRepo, '.ethos-mission'))).toBe(true);
    expect(rig.boxGit('symbolic-ref', '--short', 'HEAD')).toBe('mission/g2');
    expect(rig.boxGit('status', '--porcelain')).toBe('');
  });

  it('a folder without this mission marker is left alone and the seed still refuses', async () => {
    rig = folderWithLeftovers('another-mission');
    const backupRoot = join(rig.root, 'state', 'stranded');
    const out = await seedWith(rig, WINDOWS, backupRoot);
    expect((out as { error: string }).error).toMatch(/seed_folder_diverged/);
    expect(readFileSync(join(rig.boxRepo, 'src', 'auth', 'session.ts'), 'utf8')).toBe('export {}');
    expect(existsSync(backupRoot)).toBe(false);
  });

  it('a file changed after the failed goal ended (the owner) is kept, so the seed still refuses', async () => {
    rig = folderWithLeftovers();
    const later = (NOW + 3_600_000) / 1000;
    utimesSync(join(rig.boxRepo, 'README.md'), later, later);
    const backupRoot = join(rig.root, 'state', 'stranded');
    const out = await seedWith(rig, WINDOWS, backupRoot);
    expect((out as { error: string }).error).toMatch(/seed_folder_diverged: README\.md/);
    expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toBe('changed by the failed goal');
  });

  it('with no failed goal to blame nothing moves', async () => {
    rig = folderWithLeftovers();
    const out = await seedWith(rig, [], join(rig.root, 'state', 'stranded'));
    expect((out as { error: string }).error).toMatch(/seed_folder_diverged/);
    expect(existsSync(join(rig.boxRepo, 'src', 'auth', 'session.ts'))).toBe(true);
  });

  it('standard mode keeps the wait: the mounts move nothing without YOLO', async () => {
    rig = gitRig({ mounted: true });
    const mounts = createMissionWorkspaceMounts({ stateDir: join(rig.root, 'state') });
    const noted: unknown[] = [];
    mounts.bind({
      missionOfGoalKey: () => null,
      workspaceFolderOf: async () => ({ folder: rig.boxRepo }),
      workspaceNetworkOf: async () => 'open',
      networkRestrictionOf: async () => undefined,
      strandWindowsOf: async () => ({ yolo: false, windows: WINDOWS }),
      noteFyi: (_m, p) => noted.push(p),
    });
    expect(await mounts.strandLeftovers('m1', [{ status: '??', path: 'x.ts' }])).toBeNull();
    expect(noted).toEqual([]);
  });

  it('an exhausted goal with no completedAt is windowed to its last event, so a file written an hour in is moved', async () => {
    rig = folderWithLeftovers();
    const startedAt = NOW - 2 * 3_600_000;
    // Live goal g_012641b516124814: started_at set, completed_at NULL, events running an hour on.
    const window = strandWindowOf('g-exhausted', { startedAt, completedAt: null }, [
      { createdAt: startedAt + 1000 },
      { createdAt: startedAt + 3_600_000 },
    ]);
    expect(window).toEqual({
      goalId: 'g-exhausted',
      fromMs: startedAt,
      toMs: startedAt + 3_600_000,
    });
    const written = (startedAt + 3_000_000) / 1000;
    for (const f of ['README.md', join('src', 'auth', 'session.ts')]) {
      utimesSync(join(rig.boxRepo, f), written, written);
    }
    // The old one-instant window (startedAt..startedAt) misses it: slack is only a minute.
    const before = await seedWith(
      rig,
      [{ goalId: 'g-exhausted', fromMs: startedAt, toMs: startedAt }],
      join(rig.root, 'state', 'stranded-old'),
    );
    expect((before as { error: string }).error).toMatch(/seed_folder_diverged/);
    expect(await seedWith(rig, [window], join(rig.root, 'state', 'stranded'))).toEqual({
      ok: true,
    });
    expect(existsSync(join(rig.boxRepo, 'src', 'auth', 'session.ts'))).toBe(false);
  });

  it("files the failed goal's own .gitignore hid are moved too, so the next seed starts clean (live: junit.xml)", async () => {
    // Live goal g_a93bc9c5e07e406e added `/junit.xml` and `/test-results/` to `.gitignore`: the first list did not
    // show its junit reports, the move took `.gitignore` out, and the re-seed refused on the files it had hidden.
    rig = folderWithLeftovers();
    writeFileSync(join(rig.boxRepo, '.gitignore'), '/junit.xml\n/test-results/\n');
    mkdirSync(join(rig.boxRepo, 'test-results'));
    writeFileSync(join(rig.boxRepo, 'junit.xml'), '<testsuites/>');
    writeFileSync(join(rig.boxRepo, 'test-results', 'junit.xml'), '<testsuites/>');
    const backupRoot = join(rig.root, 'state', 'stranded');
    expect(await seedWith(rig, WINDOWS, backupRoot)).toEqual({ ok: true });
    const dir = join(backupRoot, `g-failed-${new Date(NOW).toISOString().replace(/[:.]/g, '-')}`);
    for (const f of ['.gitignore', 'junit.xml', join('test-results', 'junit.xml')]) {
      expect(existsSync(join(dir, f))).toBe(true);
      expect(existsSync(join(rig.boxRepo, f))).toBe(false);
    }
    expect(rig.boxGit('status', '--porcelain', '--untracked-files=all')).toBe('');
  });

  it('strandWindowOf takes the widest of started, completed and event times', () => {
    expect(
      strandWindowOf('g', { startedAt: 500, completedAt: 900 }, [
        { createdAt: 400 },
        { createdAt: 700 },
      ]),
    ).toEqual({ goalId: 'g', fromMs: 400, toMs: 900 });
    expect(strandWindowOf('g', { startedAt: 500, completedAt: null }, [])).toEqual({
      goalId: 'g',
      fromMs: 500,
      toMs: 500,
    });
  });

  it('never acts on a path that leaves the folder or names the marker', () => {
    rig = folderWithLeftovers();
    const out = strandLeftoverFiles({
      folder: rig.boxRepo,
      missionId: 'm1',
      backupRoot: join(rig.root, 'state', 'stranded'),
      windows: WINDOWS,
      entries: [
        { status: '??', path: '../outside.txt' },
        { status: '??', path: '.ethos-mission' },
        { status: '??', path: '/etc/passwd' },
      ],
    });
    expect(out?.moved).toEqual([]);
    expect(out?.kept).toEqual(['../outside.txt', '.ethos-mission', '/etc/passwd']);
  });
});
