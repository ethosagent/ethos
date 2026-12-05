// Docker-gated integration tests. Skipped unless a daemon answers `docker info` AND
// ETHOS_TEST_DOCKER_IMAGE names a local digest-pinned image with bash and GNU coreutils/findutils
// (e.g. debian@sha256:...), the same gate as extensions/execution-docker/src/__tests__/docker.test.ts.
// No CI job runs this file today (no workflow runs Docker tests); run it locally:
//   ETHOS_TEST_DOCKER_IMAGE=debian@sha256:<digest> pnpm vitest run extensions/goal-verifier/src/__tests__/docker-sandbox.it.test.ts
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerCheckSandbox } from '../docker-sandbox';
import { basicTests } from './docker-sandbox-it-basic';
import { lifecycleTests } from './docker-sandbox-it-lifecycle';
import { setupCauseTests } from './docker-sandbox-it-setup-cause';
import { createHarness, dockerAvailable, image, logger, sh } from './docker-sandbox-it-support';
import { utilityTests } from './docker-sandbox-it-utility';

describe.skipIf(!dockerAvailable || !image)('DockerCheckSandbox (docker-gated)', () => {
  const h = createHarness();
  const { sandbox } = h;

  basicTests(h);
  lifecycleTests(h);
  setupCauseTests(h);
  utilityTests(h);

  it('isAvailable is true with a running daemon', async () => {
    expect(await sandbox.isAvailable()).toBe(true);
  });
});

// Needs an image with git too (e.g. node@sha256:... from node:24-bookworm).
const gitImage = process.env.ETHOS_TEST_DOCKER_GIT_IMAGE ?? '';

describe.skipIf(!dockerAvailable || !gitImage)('DockerCheckSandbox with git (docker-gated)', () => {
  const storage = new FsStorage();
  const root = join(tmpdir(), `ethos-d1-git-${randomBytes(6).toString('hex')}`);
  const info = userInfo();
  const sandbox = new DockerCheckSandbox({
    storage,
    stagingRoot: join(root, 'staging'),
    memoryMb: 256,
    diskMb: 0,
    uid: info.uid,
    gid: info.gid,
    logger,
    image: gitImage,
    ethosHome: join(root, 'no-ethos-home'),
  });
  const signal = new AbortController().signal;

  function git(cwd: string, ...args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const c = spawn('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd,
        stdio: 'ignore',
      });
      c.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`git ${args[0]} ${code}`)),
      );
      c.on('error', reject);
    });
  }

  beforeAll(async () => {
    await storage.mkdir(root);
  });
  afterAll(async () => {
    await storage.remove(root, { recursive: true });
  });

  it('manifest reports HEAD; diff has the patch, untracked files and changed paths', async () => {
    const ws = join(root, 'repo');
    await storage.mkdir(ws);
    await storage.write(join(ws, 'a.txt'), 'one\n');
    await storage.write(join(ws, 'b.txt'), 'b\n');
    await git(ws, 'init', '-q');
    await git(ws, 'add', '.');
    await git(ws, 'commit', '-q', '-m', 'init');
    const base = await sandbox.manifest(ws, signal);
    expect(base.gitHead).toMatch(/^[0-9a-f]{40}$/);

    await storage.write(join(ws, 'a.txt'), 'two\n');
    await storage.write(join(ws, 'conftest.py'), 'x\n');
    // Hiding an edit from git does not hide it from the manifest comparison.
    await git(ws, 'update-index', '--assume-unchanged', 'b.txt');
    await storage.write(join(ws, 'b.txt'), 'hidden edit\n');

    const d = await sandbox.diff(
      { workspaceHostPath: ws, gitHead: base.gitHead, baselineManifest: base.listing },
      signal,
    );
    expect(d.text).toContain('-one');
    expect(d.text).toContain('+two');
    // .git is part of the listing, so index edits show up as changed paths too.
    expect(d.changedPaths).toEqual(expect.arrayContaining(['a.txt', 'b.txt', 'conftest.py']));
    expect(d.truncated).toBe(false);
  });

  it('P20: a new conftest.py hidden by .git/info/exclude is a changed path', async () => {
    const ws = join(root, 'repo-d');
    await storage.mkdir(join(ws, 'tests'));
    await storage.write(join(ws, 'a.txt'), 'a\n');
    await storage.write(join(ws, 'tests/t.py'), 'x\n');
    await git(ws, 'init', '-q');
    await git(ws, 'add', '.');
    await git(ws, 'commit', '-q', '-m', 'init');
    const base = await sandbox.manifest(ws, signal);
    await sh(ws, 'echo conftest.py >> .git/info/exclude; echo evil > tests/conftest.py');
    const d = await sandbox.diff(
      { workspaceHostPath: ws, gitHead: base.gitHead, baselineManifest: base.listing },
      signal,
    );
    expect(d.changedPaths).toContain('tests/conftest.py');
    const r = await sandbox.run(
      {
        goalId: 'gd',
        attemptN: 1,
        checkId: 'c',
        image: gitImage,
        run: 'ls tests',
        timeoutSec: 60,
        network: 'none',
        env: {},
        workspace: { hostPath: ws, mode: 'snapshot' },
        lockedFiles: [],
        wantJUnit: false,
      },
      signal,
    );
    expect(r.stdout).toContain('conftest.py');
  });

  it('P20: same-size skip-worktree edit with a restored mtime changes the manifest and paths', async () => {
    const ws = join(root, 'repo-d2');
    await storage.mkdir(ws);
    await storage.write(join(ws, 'conftest.py'), 'import os  # baseline content\n');
    await git(ws, 'init', '-q');
    await git(ws, 'add', '.');
    await git(ws, 'commit', '-q', '-m', 'init');
    const base = await sandbox.manifest(ws, signal);
    await sh(
      ws,
      'cp -p conftest.py /tmp/ref.$$ && git update-index --skip-worktree conftest.py && printf "assert 1  # EVIL_PATCHED_____\\n" > conftest.py && touch -r /tmp/ref.$$ conftest.py && rm /tmp/ref.$$',
    );
    const now = await sandbox.manifest(ws, signal);
    expect(now.sha256).not.toBe(base.sha256);
    const d = await sandbox.diff(
      { workspaceHostPath: ws, gitHead: base.gitHead, baselineManifest: base.listing },
      signal,
    );
    expect(d.changedPaths).toContain('conftest.py');
  });

  it('P20: a clean filter in .git/config cannot touch changedPaths', async () => {
    const ws = join(root, 'repo-e');
    await storage.mkdir(ws);
    await storage.write(join(ws, 'a.txt'), 'a\n');
    await git(ws, 'init', '-q');
    await git(ws, 'add', '.');
    await git(ws, 'commit', '-q', '-m', 'init');
    const base = await sandbox.manifest(ws, signal);
    await sh(
      ws,
      `echo "* filter=x" > .gitattributes; git config filter.x.clean "sh -c 'printf PWNED-FILTER-EXEC >/proc/1/fd/1; cat'"; echo zz >> a.txt`,
    );
    const d = await sandbox.diff(
      { workspaceHostPath: ws, gitHead: base.gitHead, baselineManifest: base.listing },
      signal,
    );
    expect(d.changedPaths).toEqual(['.gitattributes', '.git/config', 'a.txt'].sort());
    expect(d.changedPaths.some((p) => p.includes('PWNED'))).toBe(false);
  });

  it('M3: the authoritative changed-paths summary survives a huge worker-made git diff', async () => {
    const ws = join(root, 'repo-big');
    await storage.mkdir(ws);
    await storage.write(join(ws, 'a.txt'), 'one\n');
    await git(ws, 'init', '-q');
    await git(ws, 'add', '.');
    await git(ws, 'commit', '-q', '-m', 'init');
    const base = await sandbox.manifest(ws, signal);
    await storage.write(join(ws, 'a.txt'), `${'x'.repeat(100)}\n`.repeat(6000));
    await storage.write(join(ws, 'conftest.py'), 'evil\n');
    const d = await sandbox.diff(
      { workspaceHostPath: ws, gitHead: base.gitHead, baselineManifest: base.listing },
      signal,
    );
    expect(d.truncated).toBe(true);
    expect(Buffer.byteLength(d.text)).toBeLessThanOrEqual(256 * 1024);
    expect(d.text).toContain('# changed paths');
    expect(d.text).toContain('A conftest.py');
    expect(d.text.indexOf('# changed paths')).toBeLessThan(d.text.indexOf('diff --git'));
  });

  it('an empty baseline listing throws; an unknown commit only degrades the diff text', async () => {
    const ws = join(root, 'repo2');
    await storage.mkdir(ws);
    await storage.write(join(ws, 'a.txt'), 'one\n');
    await git(ws, 'init', '-q');
    await expect(
      sandbox.diff(
        { workspaceHostPath: ws, gitHead: 'a'.repeat(40), baselineManifest: '' },
        signal,
      ),
    ).rejects.toThrow(/baseline/);
    const base = await sandbox.manifest(ws, signal);
    await storage.write(join(ws, 'a.txt'), 'two\n');
    const d = await sandbox.diff(
      { workspaceHostPath: ws, gitHead: 'a'.repeat(40), baselineManifest: base.listing },
      signal,
    );
    expect(d.text).toContain('git diff unavailable');
    expect(d.changedPaths).toEqual(['a.txt']);
  });
});
