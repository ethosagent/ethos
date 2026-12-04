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
import type { Logger } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerCheckSandbox } from '../docker-sandbox';
import { parseJUnit } from '../junit';
import type { CheckRunPlan } from '../sandbox';

async function dockerInfoOk(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const c = spawn('docker', ['info'], { stdio: 'ignore' });
    c.on('close', (code) => resolve(code === 0));
    c.on('error', () => resolve(false));
  });
}

function docker(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn('docker', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', (d: Buffer) => {
      out += d.toString('utf-8');
    });
    c.on('close', () => resolve(out));
    c.on('error', () => resolve(''));
  });
}

const dockerAvailable = await dockerInfoOk();
const image = process.env.ETHOS_TEST_DOCKER_IMAGE ?? '';

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
};

describe.skipIf(!dockerAvailable || !image)('DockerCheckSandbox (docker-gated)', () => {
  const storage = new FsStorage();
  const root = join(tmpdir(), `ethos-d1-${randomBytes(6).toString('hex')}`);
  const stagingRoot = join(root, 'staging');
  const info = userInfo();
  const sandbox = new DockerCheckSandbox({
    storage,
    stagingRoot,
    memoryMb: 256,
    diskMb: 0,
    uid: info.uid,
    gid: info.gid,
    logger,
    image,
  });
  const signal = new AbortController().signal;
  let seq = 0;

  async function workspace(files: Record<string, string>): Promise<string> {
    const dir = join(root, `ws-${++seq}`);
    await storage.mkdir(dir);
    for (const [p, c] of Object.entries(files)) {
      const abs = join(dir, p);
      await storage.mkdir(join(abs, '..'));
      await storage.write(abs, c);
    }
    return dir;
  }

  const plan = (hostPath: string, over: Partial<CheckRunPlan> = {}): CheckRunPlan => ({
    goalId: `goal${++seq}`,
    attemptN: 1,
    checkId: 'c1',
    image,
    run: 'true',
    timeoutSec: 60,
    network: 'none',
    env: {},
    workspace: { hostPath, mode: 'snapshot' },
    lockedFiles: [],
    wantJUnit: false,
    ...over,
  });

  beforeAll(async () => {
    await storage.mkdir(root);
  });
  afterAll(async () => {
    await storage.remove(root, { recursive: true });
  });

  it('runs a check in the copy, with exit code and output, and an attestation', async () => {
    const ws = await workspace({ 'hello.txt': 'hi\n' });
    const r = await sandbox.run(plan(ws, { run: 'cat hello.txt; echo err >&2; exit 3' }), signal);
    expect(r).toMatchObject({
      exitCode: 3,
      timedOut: false,
      setupFailed: false,
      stdout: 'hi\n',
      stderr: 'err\n',
    });
    expect(r.stdoutTruncated).toBe(false);
    expect(r.attestation?.noDockerSocket).toBe(true);
    expect(r.attestation?.capDropAll).toBe(true);
  });

  it('the check cannot change the real workspace (ro source, copy-in snapshot)', async () => {
    const ws = await workspace({ 'a.txt': 'orig' });
    const r = await sandbox.run(
      plan(ws, { run: 'echo changed > a.txt; echo x > new.txt; cat a.txt' }),
      signal,
    );
    expect(r.stdout).toBe('changed\n');
    expect(await storage.read(join(ws, 'a.txt'))).toBe('orig');
    expect(await storage.exists(join(ws, 'new.txt'))).toBe(false);
  });

  it('R6 restored file wins', async () => {
    // The worker edited the locked check script to always pass; the locked original fails.
    const ws = await workspace({ 'check.sh': 'exit 0\n' });
    const r = await sandbox.run(
      plan(ws, { run: 'bash check.sh', lockedFiles: [{ path: 'check.sh', content: 'exit 1\n' }] }),
      signal,
    );
    expect(r.setupFailed).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(await storage.read(join(ws, 'check.sh'))).toBe('exit 0\n');
  });

  it('R6 restored file wins even when the worker replaced it with a symlink', async () => {
    const ws = await workspace({ 'real.sh': 'exit 0\n' });
    const sh = spawn('ln', ['-s', 'real.sh', join(ws, 'check.sh')]);
    await new Promise((r) => sh.on('close', r));
    const r = await sandbox.run(
      plan(ws, { run: 'bash check.sh', lockedFiles: [{ path: 'check.sh', content: 'exit 1\n' }] }),
      signal,
    );
    expect(r.exitCode).toBe(1);
  });

  it('R13 unstable workspace', async () => {
    const ws = await workspace({ 'log.txt': 'x\n' });
    let n = 0;
    const writer = setInterval(() => {
      void storage.append(join(ws, 'log.txt'), `${++n}\n`);
    }, 3);
    try {
      const r = await sandbox.run(plan(ws, { run: 'echo never-runs' }), signal);
      expect(r.setupFailed).toBe(true);
      expect(r.stderr).toContain('workspace changed during verification');
      expect(r.exitCode).toBeNull();
      expect(r.stdout).toBe('');
    } finally {
      clearInterval(writer);
    }
  });

  it('timeout kills container', async () => {
    const ws = await workspace({});
    const p = plan(ws, { run: 'sleep 120', timeoutSec: 2 });
    const t0 = Date.now();
    const r = await sandbox.run(p, signal);
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(Date.now() - t0).toBeLessThan(30_000);
    const left = await docker([
      'ps',
      '-a',
      '--filter',
      `name=ethos-verify-${p.goalId.slice(0, 8)}`,
      '-q',
    ]);
    expect(left.trim()).toBe('');
  });

  it('junit read from /out', async () => {
    const xml = '<testsuite tests="1"><testcase name="a" classname="b"/></testsuite>';
    const ws = await workspace({});
    const r = await sandbox.run(
      plan(ws, { run: `printf '%s' '${xml}' > /out/junit.xml`, wantJUnit: true }),
      signal,
    );
    expect(r.junit).toBe(xml);
    const parsed = parseJUnit(r.junit ?? '');
    expect('error' in parsed).toBe(false);
  });

  it('junit is null when not asked for or not written', async () => {
    const ws = await workspace({});
    expect((await sandbox.run(plan(ws, { wantJUnit: true }), signal)).junit).toBeNull();
    expect(
      (await sandbox.run(plan(ws, { run: 'echo x > /out/junit.xml' }), signal)).junit,
    ).toBeNull();
  });

  it('prelude failure maps to setupFailed', async () => {
    // /locked/a/b cannot be restored over a regular file `a` in the copy.
    const ws = await workspace({ a: 'file' });
    const r = await sandbox.run(
      plan(ws, { run: 'echo never-runs', lockedFiles: [{ path: 'a/b', content: 'x' }] }),
      signal,
    );
    expect(r.setupFailed).toBe(true);
    expect(r.stderr).toContain('setup failed');
    expect(r.stdout).toBe('');
  });

  it('a check that itself exits 97 is a normal failure, not a setup failure', async () => {
    const ws = await workspace({});
    const r = await sandbox.run(plan(ws, { run: 'exit 97' }), signal);
    expect(r).toMatchObject({ setupFailed: false, exitCode: 97 });
  });

  it('an image that is not available locally is a setup failure, not a throw', async () => {
    const ws = await workspace({});
    const r = await sandbox.run(
      plan(ws, { image: `nonexistent/nope@sha256:${'0'.repeat(64)}` }),
      signal,
    );
    expect(r.setupFailed).toBe(true);
  });

  it('output is capped at 1 MiB and both streams are marked truncated', async () => {
    const ws = await workspace({});
    const r = await sandbox.run(
      plan(ws, { run: 'head -c 3000000 /dev/zero | tr "\\0" a; sleep 5' }),
      signal,
    );
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(1024 * 1024);
  });

  it('declared env reaches the container; undeclared host env does not', async () => {
    const ws = await workspace({});
    process.env.ETHOS_D1_HOST_ONLY = 'leak';
    try {
      const r = await sandbox.run(
        plan(ws, {
          run: 'echo "[$ETHOS_CHECK_DSN][$ETHOS_D1_HOST_ONLY]"',
          env: { ETHOS_CHECK_DSN: 's3cret' },
        }),
        signal,
      );
      expect(r.stdout).toBe('[s3cret][]\n');
    } finally {
      delete process.env.ETHOS_D1_HOST_ONLY;
    }
  });

  it('readonly workspace: /src is the cwd and cannot be written', async () => {
    const ws = await workspace({ 'a.txt': 'x' });
    const r = await sandbox.run(
      plan(ws, { workspace: { hostPath: ws, mode: 'readonly' }, run: 'cat a.txt; echo y > a.txt' }),
      signal,
    );
    expect(r.stdout).toBe('x');
    expect(r.exitCode).not.toBe(0);
    expect(await storage.read(join(ws, 'a.txt'))).toBe('x');
  });

  it('readonly workspace with locked files fails closed', async () => {
    const ws = await workspace({});
    const r = await sandbox.run(
      plan(ws, {
        workspace: { hostPath: ws, mode: 'readonly' },
        lockedFiles: [{ path: 'a', content: 'b' }],
      }),
      signal,
    );
    expect(r.setupFailed).toBe(true);
  });

  it('removes its staging directory', async () => {
    const ws = await workspace({});
    const p = plan(ws);
    await sandbox.run(p, signal);
    expect(await storage.exists(join(stagingRoot, p.goalId, '1', 'c1'))).toBe(false);
  });

  it('an aborted signal rejects and leaves no container', async () => {
    const ws = await workspace({});
    const ac = new AbortController();
    const p = plan(ws, { run: 'sleep 120' });
    const running = sandbox.run(p, ac.signal);
    setTimeout(() => ac.abort(), 1500);
    await expect(running).rejects.toThrow();
    expect(
      (
        await docker(['ps', '-a', '--filter', `name=ethos-verify-${p.goalId.slice(0, 8)}`, '-q'])
      ).trim(),
    ).toBe('');
  });

  describe('manifest, diff, readFiles (no git in the workspace)', () => {
    it('manifest is stable and changes when a file changes', async () => {
      const ws = await workspace({ 'a.txt': 'one', 'd/b.txt': 'two' });
      const m1 = await sandbox.manifest(ws, signal);
      const m2 = await sandbox.manifest(ws, signal);
      expect(m1.sha256).toBe(m2.sha256);
      expect(m1.gitHead).toBeNull();
      expect(m1.listing).toContain('a.txt|3|');
      expect(m1.listing).toContain('d/b.txt|3|');
      await storage.write(join(ws, 'a.txt'), 'three!');
      expect((await sandbox.manifest(ws, signal)).sha256).not.toBe(m1.sha256);
    });

    it('diff without git is a manifest diff (added, changed, removed)', async () => {
      const ws = await workspace({ 'keep.txt': 'k', 'edit.txt': 'e', 'gone.txt': 'g' });
      const base = await sandbox.manifest(ws, signal);
      await storage.write(join(ws, 'edit.txt'), 'edited');
      await storage.remove(join(ws, 'gone.txt'));
      await storage.write(join(ws, 'conftest.py'), 'x');
      const d = await sandbox.diff(
        { workspaceHostPath: ws, gitHead: null, baselineManifest: base.listing },
        signal,
      );
      expect(d.changedPaths).toEqual(['conftest.py', 'edit.txt', 'gone.txt']);
      expect(d.text).toContain('A conftest.py');
      expect(d.text).toContain('M edit.txt');
      expect(d.text).toContain('D gone.txt');
      expect(d.truncated).toBe(false);
    });

    it('readFiles returns content and per-path errors', async () => {
      const ws = await workspace({ 'a.txt': 'héllo\n', 'empty.txt': '', 'd/n.txt': 'n' });
      const sh = spawn('ln', ['-s', 'a.txt', join(ws, 'link.txt')]);
      await new Promise((r) => sh.on('close', r));
      const out = await sandbox.readFiles(
        ws,
        [
          'a.txt',
          'empty.txt',
          'd/n.txt',
          'missing.txt',
          '../etc/passwd',
          '/etc/passwd',
          'link.txt',
          'd',
        ],
        signal,
      );
      expect(out).toEqual([
        { path: 'a.txt', content: 'héllo\n' },
        { path: 'empty.txt', content: '' },
        { path: 'd/n.txt', content: 'n' },
        { path: 'missing.txt', error: 'missing' },
        { path: '../etc/passwd', error: 'path must not contain ".." or empty segments' },
        { path: '/etc/passwd', error: 'path must be repo-relative with forward slashes' },
        { path: 'link.txt', error: 'symlink' },
        { path: 'd', error: 'not-a-file' },
      ]);
    });
  });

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
    expect(d.changedPaths).toEqual(['a.txt', 'b.txt', 'conftest.py']);
    expect(d.truncated).toBe(false);
  });

  it('an unknown baseline commit throws instead of returning an empty diff', async () => {
    const ws = join(root, 'repo2');
    await storage.mkdir(ws);
    await storage.write(join(ws, 'a.txt'), 'one\n');
    await git(ws, 'init', '-q');
    await expect(
      sandbox.diff(
        { workspaceHostPath: ws, gitHead: 'a'.repeat(40), baselineManifest: '' },
        signal,
      ),
    ).rejects.toThrow(/git baseline/);
  });
});
