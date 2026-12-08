// G-MSN-VERIFY: `materializeGoalCommit` puts the exact committed HEAD of a goal's box workspace on the
// host under <state>/missions/<m>/verify/<goal>, over REAL git (the rig of mission-git-host-e2e.test.ts).
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBundleTransfer } from '../mission-git-transfer';
import { createMaterializer, verifyDirOf } from '../mission-verify-workspace';
import { type GitRig, git, gitRig } from './mission-git-rig';

let rig: GitRig;
let sha: string;

const make = (over: { bundleOf?: ReturnType<typeof createBundleTransfer> } = {}) =>
  createMaterializer({
    host: rig.host,
    boxes: rig.boxes,
    stagingDirOf: rig.stagingDirOf,
    verifyRoot: rig.verifyRoot,
    bundleOf:
      over.bundleOf ??
      createBundleTransfer({ host: rig.host, boxes: rig.boxes, stagingDirOf: rig.stagingDirOf }),
  });
const dir = () => verifyDirOf(rig.verifyRoot, 'm1', 'g1');

beforeEach(() => {
  rig = gitRig();
  const box = rig.boxRepo;
  git(rig.root, 'init', '-q', '-b', 'feat/x', box);
  writeFileSync(join(box, 'a.txt'), 'a');
  git(box, 'add', '.');
  git(box, 'commit', '-q', '-m', 'feat');
  sha = git(box, 'rev-parse', 'HEAD');
});
afterEach(() => rig.dispose());

describe('materializeGoalCommit', () => {
  it('checks out the committed HEAD under the goal verify dir and answers that sha', async () => {
    const r = await make()({ missionId: 'm1', goalId: 'g1' });
    expect(r).toEqual({ ok: true, sha, dir: dir() });
    expect(dir()).toBe(join(rig.verifyRoot, 'm1', 'g1'));
    expect(git(dir(), 'rev-parse', 'HEAD')).toBe(sha);
    expect(readFileSync(join(dir(), 'a.txt'), 'utf8')).toBe('a');
    // A second run recreates the dir from scratch (a stray file from the first is gone).
    writeFileSync(join(dir(), 'stray.txt'), 'x');
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toMatchObject({ ok: true, sha });
    expect(existsSync(join(dir(), 'stray.txt'))).toBe(false);
  });

  // The baseline listing includes `.git` (manifest-listing.ts), so the same sha must materialize to the
  // same bytes however long apart: `rmSync(<gitDir>/logs)` and `read-tree <sha>` in `createMaterializer`.
  it('materializes the same sha to the same .git-inclusive listing, a second apart', async () => {
    const listing = (): string =>
      JSON.stringify(
        readdirSync(dir(), { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => {
            const p = join(e.parentPath, e.name);
            return [relative(dir(), p), createHash('sha256').update(readFileSync(p)).digest('hex')];
          })
          .sort(),
      );
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toMatchObject({ ok: true, sha });
    const first = listing();
    expect(first).toContain('.git/index');
    await new Promise((r) => setTimeout(r, 1100));
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toMatchObject({ ok: true, sha });
    expect(listing()).toBe(first);
    expect(existsSync(join(dir(), '.git', 'logs'))).toBe(false);
  });

  it('refuses a dirty tree (tracked change or untracked file) and leaves no dir', async () => {
    writeFileSync(join(rig.boxRepo, 'a.txt'), 'changed');
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toEqual({
      ok: false,
      code: 'dirty_tree',
    });
    expect(existsSync(dir())).toBe(false);
    git(rig.boxRepo, 'checkout', '-q', 'a.txt');
    writeFileSync(join(rig.boxRepo, 'new.txt'), 'n');
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toMatchObject({ code: 'dirty_tree' });
    expect(existsSync(dir())).toBe(false);
  });

  it('refuses a detached HEAD and leaves no dir', async () => {
    git(rig.boxRepo, 'checkout', '-q', '--detach');
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toEqual({
      ok: false,
      code: 'detached_head',
    });
    expect(existsSync(dir())).toBe(false);
  });

  it('fails closed with bundle_mismatch when the bundle tip is not the sha it read', async () => {
    const real = createBundleTransfer({
      host: rig.host,
      boxes: rig.boxes,
      stagingDirOf: rig.stagingDirOf,
    });
    const lying = (o: Parameters<typeof real>[0]) => real({ ...o, sha: 'f'.repeat(40) });
    const r = await make({ bundleOf: lying })({ missionId: 'm1', goalId: 'g1' });
    expect(r).toEqual({ ok: false, code: 'bundle_mismatch' });
    expect(existsSync(dir())).toBe(false);
  });

  // The verify dirs are under the OS cache dir, which other local users may share: every dir from the
  // `ethos` cache dir down must be a real directory we own that nobody else can write. Enforcer:
  // `vetDirChain` in mission-verify-workspace.ts.
  it('refuses a symlinked <mission> dir (materialize_failed) and writes nothing through it', async () => {
    const elsewhere = join(rig.root, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(rig.verifyRoot, { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, join(rig.verifyRoot, 'm1'));
    mkdirSync(join(elsewhere, 'g1'));
    writeFileSync(join(elsewhere, 'g1', 'keep.txt'), 'victim');
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toEqual({
      ok: false,
      code: 'materialize_failed',
    });
    expect(readFileSync(join(elsewhere, 'g1', 'keep.txt'), 'utf8')).toBe('victim');
  });

  it('refuses a group-writable dir on the chain (materialize_failed)', async () => {
    const mission = join(rig.verifyRoot, 'm1');
    mkdirSync(mission, { recursive: true, mode: 0o700 });
    chmodSync(mission, 0o770);
    expect(await make()({ missionId: 'm1', goalId: 'g1' })).toEqual({
      ok: false,
      code: 'materialize_failed',
    });
    expect(existsSync(dir())).toBe(false);
  });

  it('answers no_box for a mission with no box, and never runs host git', async () => {
    const m = createMaterializer({
      host: async () => {
        throw new Error('host git must not run');
      },
      boxes: rig.noBox,
      stagingDirOf: rig.stagingDirOf,
      verifyRoot: rig.verifyRoot,
      bundleOf: async () => ({ ok: false, code: 'x' }),
    });
    expect(await m({ missionId: 'm1', goalId: 'g1' })).toEqual({ ok: false, code: 'no_box' });
  });
});
