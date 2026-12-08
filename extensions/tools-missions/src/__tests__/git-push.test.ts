// Task 2.7: `git_push`. Uses a REAL temp bare repo and REAL git through an exec port that shells out
// locally (the same port wiring binds to the sandbox), so the push and the undo are exercised for
// real; only the ledger is a structural fake, because tools-missions may not import mission-runner
// (ARCHITECTURE.md layers: an extension does not reach a sibling extension). The real ledger's
// run/undo contract is pinned by mission-runner's action-ledger.test.ts.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Tool, ToolContext } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createGitPushTool,
  createGitPushUndoPort,
  type GitBundleOf,
  type GitExec,
  type GitLedgerPort,
  type GitPushRecordInput,
} from '../git';
import { normalizeGitRemotePath } from '../git-remote';

const run = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

const realExec: GitExec = async (args, opts) => {
  try {
    const r = await run('git', [...args], { cwd: opts.cwd, env: GIT_ENV });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: '',
      stderr: err.stderr ?? '',
    };
  }
};

const git = async (cwd: string, ...args: string[]) =>
  (await run('git', args, { cwd, env: GIT_ENV })).stdout.trim();

interface Row {
  input: GitPushRecordInput;
  state: 'intent' | 'done' | 'failed';
  result?: unknown;
}

/** A structural ledger: one row per key; a repeat key is `skip`; the row is an `intent` while the effect runs. */
function fakeLedger() {
  const rows = new Map<string, Row>();
  const seenDuringEffect: Array<Row['state']> = [];
  const ledger: GitLedgerPort = {
    async run(input, effect) {
      const key = input.idempotencyKey ?? '';
      const prior = rows.get(key);
      if (prior) return { status: 'skip', action: { id: key } };
      const row: Row = { input, state: 'intent' };
      rows.set(key, row);
      const out = await effect();
      seenDuringEffect.push(rows.get(key)?.state ?? 'intent');
      row.state = out.state ?? 'done';
      if (out.result !== undefined) row.result = out.result;
      return { status: 'ran', action: { id: key } };
    },
  };
  return { ledger, rows, seenDuringEffect };
}

let dir: string;
let bare: string;
let work: string;
let sha: string;

const ctx = (workingDir: string): ToolContext => ({
  sessionId: 'sess1',
  sessionKey: 'goal:g1:1',
  platform: 'test',
  workingDir,
  currentTurn: 0,
  messageCount: 0,
  abortSignal: new AbortController().signal,
  emit: () => undefined,
  resultBudgetChars: 80_000,
});

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-push-')));
  bare = join(dir, 'auth-flow.git');
  work = join(dir, 'work');
  mkdirSync(work);
  await git(dir, 'init', '--bare', '-q', bare);
  await git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'a.txt'), 'hello');
  await git(work, 'add', 'a.txt');
  await git(work, 'commit', '-q', '-m', 'init');
  await git(work, 'checkout', '-q', '-b', 'feat/login');
  sha = await git(work, 'rev-parse', 'HEAD');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const branches = async () =>
  (await git(bare, 'for-each-ref', '--format=%(refname:short)')).split('\n').filter(Boolean);

/** The `bundleOf` port wiring binds to the box + host staging repo; here the staging repo is fed straight from `work`. */
function localBundle(calls: Array<Record<string, unknown>> = []): GitBundleOf {
  return async (a) => {
    calls.push({ ...a });
    const staging = join(dir, 'staging.git');
    await run('git', ['init', '--bare', '-q', staging]);
    await git(work, 'push', '-q', '-f', staging, `refs/heads/${a.branch}:refs/heads/${a.branch}`);
    return { ok: true, stagingDir: staging };
  };
}

function toolOf(over: { exec?: GitExec; resolve?: () => unknown; bundleOf?: GitBundleOf } = {}) {
  const l = fakeLedger();
  const tool = createGitPushTool({
    ledger: l.ledger,
    exec: over.exec ?? realExec,
    bundleOf: over.bundleOf ?? localBundle(),
    resolveMission: (over.resolve ?? (() => ({ missionId: 'm1', goalId: 'g1' }))) as never,
  }) as Tool;
  return { tool, ...l };
}
const exec = (tool: Tool, args: unknown, cwd = work) => tool.execute(args, ctx(cwd));

describe('normalizeGitRemotePath (copy of the grant gate side; same table as grant-git-remote.test.ts)', () => {
  it('accepts normal absolute paths and refuses URLs, relative, tilde, dot segments and controls', () => {
    expect(normalizeGitRemotePath('/srv//repos/a.git/')).toBe('/srv/repos/a.git');
    for (const bad of [
      'https://github.com/acme/site.git',
      'git@github.com:acme/site.git',
      '/srv/https://github.com/x',
      'repos/a.git',
      '~/ethos-test/a.git',
      '/srv/repos/../other.git',
      '/srv/./a.git',
      '/srv/a.git\n',
      '/',
      '',
    ]) {
      expect(normalizeGitRemotePath(bad), bad).toBeNull();
    }
  });
});

describe('git_push', () => {
  it('declares the tool contract', () => {
    const { tool } = toolOf();
    expect(tool.name).toBe('git_push');
    expect(tool.toolset).toBe('missions');
    expect(tool.schema).toMatchObject({ required: ['remote', 'branch'] });
  });

  it('records intent first, pushes to the bare repo, settles done with an undo recipe', async () => {
    const { tool, rows, seenDuringEffect } = toolOf();
    const r = await exec(tool, { remote: bare, branch: 'feat/login' });
    expect(r.ok).toBe(true);
    expect(await branches()).toEqual(['feat/login']);
    expect(await git(bare, 'rev-parse', 'refs/heads/feat/login')).toBe(sha);
    const [row] = [...rows.values()];
    expect(row?.input).toMatchObject({
      missionId: 'm1',
      actor: 'mission:m1',
      goalId: 'g1',
      toolName: 'git_push',
      class: 'git_push',
      target: `git:${bare}`,
      reversible: true,
      undoRecipe: { remote: bare, branch: 'feat/login', sha },
    });
    // The row was an intent when the effect ran, and is done after.
    expect(seenDuringEffect).toEqual(['intent']);
    expect(row?.state).toBe('done');
    // No secret and no shell: the recipe is a path, a branch and a sha.
    expect(JSON.stringify(row?.input.undoRecipe)).not.toMatch(/token|password|@/i);
  });

  it('normalises the remote (trailing slash) before recording the target', async () => {
    const { tool, rows } = toolOf();
    expect((await exec(tool, { remote: `${bare}/`, branch: 'feat/login' })).ok).toBe(true);
    expect([...rows.values()][0]?.input.target).toBe(`git:${bare}`);
  });

  it('a repeated push of the same commit is a skip: no second intent', async () => {
    const { tool, rows } = toolOf();
    await exec(tool, { remote: bare, branch: 'feat/login' });
    const again = await exec(tool, { remote: bare, branch: 'feat/login' });
    expect(again.ok).toBe(true);
    expect(rows.size).toBe(1);
  });

  it('undo deletes the pushed branch, and only while it still points at the pushed commit', async () => {
    const { tool, rows } = toolOf();
    await exec(tool, { remote: bare, branch: 'feat/login' });
    const recipe = [...rows.values()][0]?.input.undoRecipe;
    const undo = createGitPushUndoPort(realExec);
    expect(await undo(recipe, {} as never)).toMatchObject({ ok: true });
    expect(await branches()).toEqual([]);

    // Pushed again, then moved on by someone else: the undo must not delete newer work.
    await git(work, 'push', '-q', bare, 'feat/login');
    writeFileSync(join(work, 'b.txt'), 'more');
    await git(work, 'add', 'b.txt');
    await git(work, 'commit', '-q', '-m', 'more');
    await git(work, 'push', '-q', bare, 'feat/login');
    expect(await undo(recipe, {} as never)).toMatchObject({ ok: false });
    expect(await branches()).toEqual(['feat/login']);
  });

  it('undo refuses a recipe that is not what the tool wrote', async () => {
    const undo = createGitPushUndoPort(realExec);
    for (const recipe of [
      null,
      {},
      { remote: 'https://github.com/a/b.git', branch: 'x', sha },
      { remote: bare, branch: '--delete', sha },
      { remote: bare, branch: 'feat/login', sha: 'HEAD' },
      { remote: `${bare}/../x.git`, branch: 'feat/login', sha },
    ]) {
      expect(await undo(recipe, {} as never), JSON.stringify(recipe)).toMatchObject({ ok: false });
    }
  });

  it('refuses a URL remote, a relative path, an unsafe branch and a protected branch before recording', async () => {
    const { tool, rows } = toolOf();
    const cases: Array<[unknown, string]> = [
      [{ remote: 'https://github.com/acme/site.git', branch: 'feat/login' }, 'out_of_grant'],
      [{ remote: 'work.git', branch: 'feat/login' }, 'out_of_grant'],
      [{ remote: bare, branch: '--force' }, 'invalid_branch'],
      [{ remote: bare, branch: 'a..b' }, 'invalid_branch'],
      [{ remote: bare, branch: 'feat/login; rm -rf /' }, 'invalid_branch'],
      [{ remote: bare, branch: 'main' }, 'protected_branch'],
      [{ remote: bare, branch: 'master' }, 'protected_branch'],
      [{ remote: bare }, 'invalid_branch'],
      [{ branch: 'feat/login' }, 'out_of_grant'],
    ];
    for (const [args, code] of cases) {
      const r = await exec(tool, args);
      expect(r, JSON.stringify(args)).toMatchObject({ ok: false, code: 'input_invalid' });
      expect((r as { error: string }).error).toContain(code);
    }
    expect(rows.size).toBe(0);
    expect(await branches()).toEqual([]);
  });

  it("refuses the remote's own default branch whatever its name, so an empty repo's default is never created by a push (review 3, M3)", async () => {
    const trunk = join(dir, 'trunk.git');
    await git(dir, 'init', '--bare', '-q', '-b', 'trunk', trunk);
    await git(work, 'branch', 'trunk');
    const { tool, rows } = toolOf();
    const r = await exec(tool, { remote: trunk, branch: 'trunk' });
    expect(r).toMatchObject({ ok: false, code: 'input_invalid' });
    expect((r as { error: string }).error).toContain('protected_branch');
    expect(rows.size).toBe(0);
    expect(await git(trunk, 'for-each-ref', '--format=%(refname:short)')).toBe('');
    // Any other branch still pushes to that repo.
    expect(await exec(tool, { remote: trunk, branch: 'feat/login' })).toMatchObject({ ok: true });
  });

  it('refuses a branch that already exists on the remote (so undo-by-delete is always right)', async () => {
    await git(work, 'push', '-q', bare, 'feat/login');
    writeFileSync(join(work, 'b.txt'), 'more');
    await git(work, 'add', 'b.txt');
    await git(work, 'commit', '-q', '-m', 'more');
    const { tool, rows } = toolOf();
    const r = await exec(tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('branch_exists');
    expect(rows.size).toBe(0);
    expect(await git(bare, 'rev-parse', 'refs/heads/feat/login')).toBe(sha);
  });

  it('a branch already on the remote at the same commit, with no done row, settles failed (no undo can delete it)', async () => {
    await git(work, 'push', '-q', bare, 'feat/login');
    const { tool, rows } = toolOf();
    const r = await exec(tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect([...rows.values()][0]?.state).toBe('failed');
  });

  it('refuses a remote that cannot be read, and a call with no mission', async () => {
    const { tool, rows } = toolOf();
    const r = await exec(tool, { remote: join(dir, 'missing.git'), branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('remote_unreadable');
    const none = toolOf({ resolve: () => null });
    expect(await exec(none.tool, { remote: bare, branch: 'feat/login' })).toMatchObject({
      ok: false,
    });
    expect(rows.size + none.rows.size).toBe(0);
  });

  it('settles failed when git push exits non-zero, and passes argv with no shell', async () => {
    const calls: string[][] = [];
    const failing: GitExec = async (args, opts) => {
      calls.push([...args]);
      if (args.includes('push')) return { code: 1, stdout: '', stderr: 'rejected' };
      return realExec(args, opts);
    };
    const { tool, rows } = toolOf({ exec: failing });
    const r = await exec(tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect([...rows.values()][0]?.state).toBe('failed');
    const push = calls.find((c) => c.includes('push'));
    expect(push).toEqual([
      '--git-dir',
      join(dir, 'staging.git'),
      'push',
      '--force-with-lease=refs/heads/feat/login:',
      bare,
      `${sha}:refs/heads/feat/login`,
    ]);
    expect(push).not.toContain('--force');
    expect(push).not.toContain('--no-verify');
  });

  it('pushes create-only: the lease expects the ref to be absent, so a ref that appeared meanwhile is not overwritten', async () => {
    const racing: GitBundleOf = async (a) => {
      const out = await localBundle()(a);
      // Someone else creates the branch on the remote between the check and the push.
      await git(work, 'commit', '-q', '--allow-empty', '-m', 'other');
      await git(work, 'push', '-q', bare, 'feat/login');
      await git(work, 'reset', '-q', '--hard', sha);
      return out;
    };
    const { tool, rows } = toolOf({ bundleOf: racing });
    const r = await exec(tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(await git(bare, 'rev-parse', 'refs/heads/feat/login')).not.toBe(sha);
    expect([...rows.values()][0]?.state).toBe('failed');
  });

  it('no in-box (worktree) argv names the remote path, and the bundle port is never told it', async () => {
    const calls: Array<{ args: string[]; where: string }> = [];
    const bundles: Array<Record<string, unknown>> = [];
    const spy: GitExec = async (args, opts) => {
      calls.push({ args: [...args], where: opts.where });
      return realExec(args, opts);
    };
    const { tool } = toolOf({ exec: spy, bundleOf: localBundle(bundles) });
    expect((await exec(tool, { remote: bare, branch: 'feat/login' })).ok).toBe(true);
    const inBox = calls.filter((c) => c.where === 'worktree');
    expect(inBox.length).toBeGreaterThan(0);
    for (const c of inBox) expect(c.args.join(' ')).not.toContain(bare);
    expect(JSON.stringify(bundles)).not.toContain(bare);
    expect(bundles).toEqual([
      { missionId: 'm1', workspaceKey: expect.any(String), branch: 'feat/login', sha },
    ]);
  });

  it('checks the remote with a host rev-parse/for-each-ref, never ls-remote', async () => {
    const calls: Array<{ args: string[]; where: string }> = [];
    const spy: GitExec = async (args, opts) => {
      calls.push({ args: [...args], where: opts.where });
      return realExec(args, opts);
    };
    await exec(toolOf({ exec: spy }).tool, { remote: bare, branch: 'feat/login' });
    expect(calls.some((c) => c.args.includes('ls-remote'))).toBe(false);
    const check = calls.find((c) => c.args.includes('for-each-ref'));
    expect(check?.where).toBe('remote');
    expect(check?.args.slice(0, 2)).toEqual(['--git-dir', bare]);
  });

  it('settles failed with bundle_mismatch / bundle_too_large from the port, and never pushes', async () => {
    for (const code of ['bundle_mismatch', 'bundle_too_large']) {
      const calls: string[][] = [];
      const spy: GitExec = async (args, opts) => {
        calls.push([...args]);
        return realExec(args, opts);
      };
      const { tool, rows } = toolOf({
        exec: spy,
        bundleOf: async () => ({ ok: false, code }),
      });
      const r = await exec(tool, { remote: bare, branch: 'feat/login' });
      expect(r, code).toMatchObject({ ok: false, code: 'execution_failed' });
      expect((r as { error: string }).error).toContain(code);
      expect([...rows.values()][0]?.state).toBe('failed');
      expect(calls.some((c) => c.includes('push'))).toBe(false);
      expect(await branches()).toEqual([]);
    }
  });

  it('never runs git against anything but the normalised argv (a hostile branch never reaches exec)', async () => {
    const calls: string[][] = [];
    const spy: GitExec = async (args, opts) => {
      calls.push([...args]);
      return realExec(args, opts);
    };
    const { tool } = toolOf({ exec: spy });
    await exec(tool, { remote: bare, branch: '$(touch /tmp/pwn)' });
    expect(calls).toEqual([]);
  });
});

describe('git_push with a sha (lands from host staging, no box)', () => {
  const verified = async (q: { sha?: string }) =>
    q.sha === sha ? { level: 'verified' as const, sha } : null;

  /** The box is gone: any worktree call throws; bundleOf must never run. */
  function boxless(over: { verificationOf?: unknown; stagingDirOf?: unknown } = {}) {
    const calls: Array<{ args: string[]; where: string }> = [];
    const gone: GitExec = async (args, opts) => {
      calls.push({ args: [...args], where: opts.where });
      if (opts.where === 'worktree') throw new Error('box_unavailable');
      return realExec(args, opts);
    };
    const l = fakeLedger();
    const tool = createGitPushTool({
      ledger: l.ledger,
      exec: gone,
      bundleOf: async () => {
        throw new Error('bundleOf must not run on the sha path');
      },
      resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
      verificationOf: (over.verificationOf ?? verified) as never,
      stagingDirOf: (over.stagingDirOf ?? (() => join(dir, 'staging.git'))) as never,
    }) as Tool;
    return { tool, calls, ...l };
  }
  const feedStaging = async () => {
    const staging = join(dir, 'staging.git');
    await run('git', ['init', '--bare', '-q', staging]);
    await git(work, 'push', '-q', staging, 'feat/login:refs/incoming/feat/login');
    return staging;
  };

  it('pushes the verified sha from staging create-only, never touching the box', async () => {
    await feedStaging();
    const { tool, calls, rows } = boxless();
    const r = await exec(tool, { remote: bare, branch: 'feat/login', sha });
    expect(r.ok).toBe(true);
    expect(await git(bare, 'rev-parse', 'refs/heads/feat/login')).toBe(sha);
    expect(calls.some((c) => c.where === 'worktree')).toBe(false);
    expect(
      calls.some((c) => c.args.includes('cat-file') && c.args.includes(`${sha}^{commit}`)),
    ).toBe(true);
    expect([...rows.values()][0]?.input.undoRecipe).toEqual({
      remote: bare,
      branch: 'feat/login',
      sha,
    });
  });

  it('refuses a sha that is not verified (not_verified) before recording or pushing', async () => {
    await feedStaging();
    const { tool, rows } = boxless({ verificationOf: async () => null });
    const r = await exec(tool, { remote: bare, branch: 'feat/login', sha });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('not_verified');
    expect(rows.size).toBe(0);
    expect(await branches()).toEqual([]);
  });

  it('a branch push whose box answers 126 reports box_unavailable, not a missing branch', async () => {
    const unreachable: GitExec = async (args, opts) =>
      opts.where === 'worktree' ? { code: 126, stdout: '', stderr: 'held' } : realExec(args, opts);
    const { tool } = toolOf({ exec: unreachable });
    const r = await exec(tool, { remote: bare, branch: 'feat/login' });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('box_unavailable');
  });

  it('refuses a sha missing from staging (sha_not_staged) and a malformed sha', async () => {
    await run('git', ['init', '--bare', '-q', join(dir, 'staging.git')]);
    const { tool, rows } = boxless();
    const missing = await exec(tool, { remote: bare, branch: 'feat/login', sha });
    expect(missing).toMatchObject({ ok: false });
    expect((missing as { error: string }).error).toContain('sha_not_staged');
    const bad = await exec(tool, { remote: bare, branch: 'feat/login', sha: '--upload-pack=x' });
    expect(bad).toMatchObject({ ok: false });
    expect(rows.size).toBe(0);
    expect(await branches()).toEqual([]);
  });
});
