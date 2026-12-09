// Host-side git for the mission repo, end to end over REAL git: a bare repo whose post-receive hook
// writes a marker and a `refs/notes/ci` note, a fake box in a tmpdir, the real host exec, bundle
// transfer, `git_push`, `git_merge` and the merge undo. (docs: G-MSN-GITREPO, G-MSN-GITHOST, G-MSN-CI)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createGitMergeTool,
  createGitMergeUndoPort,
  createGitNotesCi,
  createGitPushTool,
  createGitPushUndoPort,
} from '@ethosagent/tools-missions';
import type { Tool, ToolContext } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBundleTransfer } from '../mission-git-transfer';
import { createMissionGitExec } from '../mission-host-git';
import { type GitRig, git, gitRig, installHook } from './mission-git-rig';

let rig: GitRig;
let sha: string;
let mainSha: string;

const ctx = (): ToolContext => ({
  sessionId: 's1',
  sessionKey: 'goal:g1:1',
  platform: 'test',
  workingDir: '/Users/me/host/dir',
  currentTurn: 0,
  messageCount: 0,
  abortSignal: new AbortController().signal,
  emit: () => undefined,
  resultBudgetChars: 80_000,
});

/** Runs the effect and answers `ran`: the real ledger's contract is pinned by action-ledger.test.ts. */
const ledger = {
  async run(_input: unknown, effect: () => Promise<unknown>) {
    await effect();
    return { status: 'ran', action: { id: 'act1' } };
  },
};

function tools(over: { boxes?: GitRig['boxes'] } = {}) {
  const boxes = over.boxes ?? rig.boxes;
  const exec = createMissionGitExec({ host: rig.host, boxes });
  const bundleOf = createBundleTransfer({ host: rig.host, boxes, stagingDirOf: rig.stagingDirOf });
  const resolveMission = () => ({ missionId: 'm1', goalId: 'g1' });
  const push = createGitPushTool({ ledger: ledger as never, exec, bundleOf, resolveMission });
  const merge = createGitMergeTool({
    ledger: ledger as never,
    exec,
    resolveMission,
    levelOf: async () => 2,
    verificationOf: async () => ({ level: 'verified', sha }),
    ciOf: createGitNotesCi(exec),
  } as never);
  return { exec, bundleOf, push: push as Tool, merge: merge as Tool };
}

const note = () => {
  try {
    return git(rig.bare, 'notes', '--ref=ci', 'show', sha);
  } catch {
    return null;
  }
};

beforeEach(() => {
  rig = gitRig();
  // The owner's one-time setup: main on the remote, and a CI hook that records itself and writes a note.
  const box = rig.boxRepo;
  mkdirSync(box, { recursive: true });
  git(box, 'init', '-q', '-b', 'main');
  writeFileSync(join(box, 'a.txt'), 'a');
  git(box, 'add', '.');
  git(box, 'commit', '-q', '-m', 'init');
  mainSha = git(box, 'rev-parse', 'HEAD');
  git(box, 'push', '-q', rig.bare, 'main');
  git(box, 'checkout', '-q', '-b', 'feat/x');
  writeFileSync(join(box, 'b.txt'), 'b');
  git(box, 'add', '.');
  git(box, 'commit', '-q', '-m', 'feat');
  sha = git(box, 'rev-parse', 'HEAD');
  installHook(
    rig.bare,
    'post-receive',
    // The note commit needs an author AND a committer: the host git env has no user config, and a
    // host whose hostname has no domain (a CI runner) cannot auto-detect one.
    'export GIT_AUTHOR_NAME=ci GIT_AUTHOR_EMAIL=ci@example.com GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@example.com\n' +
      'while read old new ref; do\n' +
      '  echo "$ref $new" >> hook-ran\n' +
      '  git notes --ref=ci add -f -m green "$new"\n' +
      'done',
  );
});
afterEach(() => rig.dispose());

describe('host git end to end', () => {
  it('git_push fires the remote hook, and the box is never given the remote path', async () => {
    const t = tools();
    const out = await t.push.execute({ remote: rig.bare, branch: 'feat/x' }, ctx());
    expect(out).toMatchObject({ ok: true });
    expect(git(rig.bare, 'rev-parse', 'refs/heads/feat/x')).toBe(sha);
    // The hook ran on the host for exactly this push and wrote the CI note.
    expect(readFileSync(join(rig.bare, 'hook-ran'), 'utf8')).toBe(`refs/heads/feat/x ${sha}\n`);
    expect(note()).toBe('green');
    // Everything the box saw: no remote path, no host cwd, only /workspace/repo as cwd.
    const seen = JSON.stringify(rig.boxCalls);
    expect(seen).not.toContain(rig.bare);
    expect(seen).not.toContain('/Users/me/host/dir');
    expect(rig.boxCalls.length).toBeGreaterThan(0);
    for (const c of rig.boxCalls) expect(c.cwd).toBe(rig.boxRepo);
    // The staging repo (host side) holds the incoming tip, and no bundle file is left behind.
    expect(git(rig.stagingDirOf('m1'), 'rev-parse', 'refs/incoming/feat/x')).toBe(sha);
    expect(existsSync(join(rig.stateDir, 'missions', 'm1', 'incoming'))).toBe(true);
  });

  it('git_merge lands only after CI is green, then the undo rewinds it by compare-and-swap', async () => {
    const t = tools();
    expect(await t.push.execute({ remote: rig.bare, branch: 'feat/x' }, ctx())).toMatchObject({
      ok: true,
    });
    // CI says nothing yet: refused.
    git(rig.bare, 'notes', '--ref=ci', 'remove', sha);
    expect(await t.merge.execute({ remote: rig.bare, branch: 'feat/x' }, ctx())).toMatchObject({
      ok: false,
      error: expect.stringContaining('ci_not_green'),
    });
    expect(git(rig.bare, 'rev-parse', 'refs/heads/main')).toBe(mainSha);
    // CI red: refused. Green: lands.
    git(rig.bare, 'notes', '--ref=ci', 'add', '-f', '-m', 'red', sha);
    expect(await t.merge.execute({ remote: rig.bare, branch: 'feat/x' }, ctx())).toMatchObject({
      ok: false,
    });
    git(rig.bare, 'notes', '--ref=ci', 'add', '-f', '-m', 'green', sha);
    expect(await t.merge.execute({ remote: rig.bare, branch: 'feat/x' }, ctx())).toMatchObject({
      ok: true,
    });
    expect(git(rig.bare, 'rev-parse', 'refs/heads/main')).toBe(sha);

    const undo = createGitMergeUndoPort(t.exec);
    const recipe = { remote: rig.bare, branch: 'main', from: mainSha, to: sha };
    expect(await undo(recipe, { missionId: 'm1', id: 'act1' })).toMatchObject({ ok: true });
    expect(git(rig.bare, 'rev-parse', 'refs/heads/main')).toBe(mainSha);
    expect(git(rig.bare, 'reflog', 'show', 'refs/heads/main')).toContain('ethos undo act1');
    // Moved off `to` meanwhile: the rewind refuses and main is untouched.
    git(rig.boxRepo, 'push', '-q', rig.bare, `${sha}:refs/heads/main`);
    git(rig.boxRepo, 'commit', '-q', '--allow-empty', '-m', 'someone else');
    const other = git(rig.boxRepo, 'rev-parse', 'HEAD');
    git(rig.boxRepo, 'push', '-q', rig.bare, `${other}:refs/heads/main`);
    expect(await undo(recipe, { missionId: 'm1', id: 'act2' })).toMatchObject({ ok: false });
    expect(git(rig.bare, 'rev-parse', 'refs/heads/main')).toBe(other);
  });

  it('the push undo deletes the branch only while it is still at the pushed sha', async () => {
    const t = tools();
    await t.push.execute({ remote: rig.bare, branch: 'feat/x' }, ctx());
    const undo = createGitPushUndoPort(t.exec);
    const recipe = { remote: rig.bare, branch: 'feat/x', sha };
    expect(await undo(recipe, { missionId: 'm1' })).toMatchObject({ ok: true });
    expect(git(rig.bare, 'for-each-ref', 'refs/heads/feat/')).toBe('');
  });

  it('a box that swaps the branch after the sha was recorded is bundle_mismatch, and nothing is pushed', async () => {
    const t = tools();
    const out = await t.bundleOf({
      missionId: 'm1',
      workspaceKey: 'goal:g1',
      branch: 'feat/x',
      sha: mainSha,
    });
    expect(out).toEqual({ ok: false, code: 'bundle_mismatch' });
    expect(git(rig.bare, 'for-each-ref', 'refs/heads/feat/')).toBe('');
    expect(existsSync(join(rig.bare, 'hook-ran'))).toBe(false);
  });

  it('a bundle over the cap is bundle_too_large and a failed bundle is bundle_failed', async () => {
    const exits = (code: number) => ({
      managerFor: async () =>
        ({
          capabilities: { stdin: true },
          exec: async () => ({
            chunks: (async function* () {
              yield { stream: 'exit', code };
            })(),
          }),
        }) as never,
    });
    const a = { missionId: 'm1', workspaceKey: 'goal:g1', branch: 'feat/x', sha };
    expect(await tools({ boxes: exits(3) }).bundleOf(a)).toEqual({
      ok: false,
      code: 'bundle_too_large',
    });
    expect(await tools({ boxes: exits(1) }).bundleOf(a)).toEqual({
      ok: false,
      code: 'bundle_failed',
    });
  });

  it('refuses a push whose branch already appeared on the remote (create-only), leaving the remote ref alone', async () => {
    const t = tools();
    git(rig.boxRepo, 'push', '-q', rig.bare, 'feat/x');
    const out = await t.push.execute({ remote: rig.bare, branch: 'feat/x' }, ctx());
    expect(out).toMatchObject({ ok: false });
    expect(git(rig.bare, 'rev-parse', 'refs/heads/feat/x')).toBe(sha);
  });
});
