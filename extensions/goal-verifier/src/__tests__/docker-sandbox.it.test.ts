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
import { sha256Hex } from '../canonical';
import {
  causeForPrelude,
  DockerCheckSandbox,
  PRELUDE_NOSPACE,
  SandboxInspectionError,
  SNAPSHOT_PRELUDE,
} from '../docker-sandbox';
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

function sh(cwd: string, cmd: string): Promise<void> {
  return new Promise((resolve) => {
    const c = spawn('bash', ['-c', cmd], { cwd, stdio: 'ignore' });
    c.on('close', () => resolve());
  });
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | 'HUNG'> =>
  Promise.race([p, new Promise<'HUNG'>((r) => setTimeout(() => r('HUNG'), ms))]);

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
  const ethosHome = join(root, 'ethos-home');
  const sandbox = new DockerCheckSandbox({
    storage,
    stagingRoot,
    memoryMb: 256,
    diskMb: 0,
    uid: info.uid,
    gid: info.gid,
    logger,
    image,
    ethosHome,
  });
  /** junit cap of 1 MiB, so the oversize cases do not write 8 MiB reports. */
  const smallJunit = new DockerCheckSandbox({
    storage,
    stagingRoot,
    memoryMb: 256,
    diskMb: 0,
    uid: info.uid,
    gid: info.gid,
    logger,
    image,
    ethosHome,
    limits: { junitBytes: 1024 * 1024 },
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
    await storage.mkdir(ethosHome);
    await storage.write(join(root, 'HOST_SECRET.txt'), 'TOP-SECRET-HOST-FILE');
  });
  afterAll(async () => {
    await sh(root, 'chmod -R u+rwX . 2>/dev/null; true');
    await storage.remove(root, { recursive: true });
  });

  it('runs a check in the copy, with exit code and output, and an attestation', async () => {
    const ws = await workspace({ 'hello.txt': 'hi\n' });
    const r = await sandbox.run(plan(ws, { run: 'cat hello.txt; echo err >&2; exit 3' }), signal);
    expect(r).toMatchObject({
      exitCode: 3,
      timedOut: false,
      setupFailed: false,
      setupCause: null,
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
    expect(r.setupCause).toBe('infra');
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

  /** Names under stagingRoot that belong to this plan (the real naming is `<goal>-<n>-<check>-<rand>`). */
  async function stagingFor(p: CheckRunPlan): Promise<string[]> {
    if (!(await storage.exists(stagingRoot))) return [];
    return (await storage.list(stagingRoot)).filter((n) => n.startsWith(`${p.goalId}-`));
  }

  it('removes its staging directory', async () => {
    const ws = await workspace({});
    const p = plan(ws, { lockedFiles: [{ path: 'l.txt', content: 'x' }], run: 'cat l.txt' });
    const r = await sandbox.run(p, signal);
    expect(r.stdout).toBe('x');
    expect(await stagingFor(p)).toEqual([]);
  });

  it('staging directories are unique per run (two concurrent runs of the same check)', async () => {
    const ws = await workspace({});
    const p = plan(ws, { run: 'sleep 6', lockedFiles: [{ path: 'l.txt', content: 'x' }] });
    const a = sandbox.run(p, signal);
    const b = sandbox.run(p, signal);
    await new Promise((r) => setTimeout(r, 3500));
    const names = await stagingFor(p);
    expect(new Set(names).size).toBe(2);
    await Promise.all([a, b]);
    expect(await stagingFor(p)).toEqual([]);
  }, 60_000);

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
      // NUL-separated records: path, type, mode, size, sha256 (every path, directories too).
      expect(m1.listing).toContain('a.txt\0f\0');
      expect(m1.listing).toContain('d/b.txt\0f\0');
      expect(m1.listing).toContain('d\0d\0');
      expect(m1.listing).toContain(sha256Hex('one'));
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

  describe('P19 container lifecycle (adversarial worker)', () => {
    it('a symlink at /out/junit.xml never returns a host file', async () => {
      const ws = await workspace({});
      const r = await sandbox.run(
        plan(ws, {
          run: `ln -s ${join(root, 'HOST_SECRET.txt')} /out/junit.xml; exit 1`,
          wantJUnit: true,
        }),
        signal,
      );
      expect(r.junit).toBeNull();
      expect(JSON.stringify(r)).not.toContain('TOP-SECRET');
    });

    it('a symlink to an in-container file is refused too (regular files only)', async () => {
      const ws = await workspace({});
      const r = await sandbox.run(
        plan(ws, { run: 'echo data > /tmp/x; ln -s /tmp/x /out/junit.xml', wantJUnit: true }),
        signal,
      );
      expect(r.junit).toBeNull();
    });

    it('P25: junitCause says why junit is null (limit, workspace) and is null when returned', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      const xml = '<testsuite tests="1"><testcase name="a" classname="b"/></testsuite>';
      const ok = await sandbox.run(
        plan(ws, { run: `printf '%s' '${xml}' > /out/junit.xml`, wantJUnit: true }),
        signal,
      );
      expect(ok).toMatchObject({ junit: xml, junitCause: null });
      const notWanted = await sandbox.run(plan(ws, { run: 'true', wantJUnit: false }), signal);
      expect(notWanted.junitCause).toBeNull();
      const big = await smallJunit.run(
        plan(ws, {
          run: 'head -c 2097152 /dev/zero | tr "\\0" a > /out/junit.xml',
          wantJUnit: true,
        }),
        signal,
      );
      expect(big).toMatchObject({ junit: null, junitCause: 'limit' });
      const link = await sandbox.run(
        plan(ws, { run: 'echo data > /tmp/x; ln -s /tmp/x /out/junit.xml', wantJUnit: true }),
        signal,
      );
      expect(link).toMatchObject({ junit: null, junitCause: 'workspace' });
      const missing = await sandbox.run(plan(ws, { run: 'true', wantJUnit: true }), signal);
      expect(missing).toMatchObject({ junit: null, junitCause: 'workspace' });
    });

    it('P25: a directory at the junit path is workspace, not infra', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      const r = await sandbox.run(
        plan(ws, { run: 'mkdir -p /out/junit.xml/x', wantJUnit: true }),
        signal,
      );
      expect(r).toMatchObject({ junit: null, junitCause: 'workspace' });
    });

    it('a FIFO or directory at the junit path is bounded and yields null', async () => {
      const ws = await workspace({});
      const a = await within(
        sandbox.run(plan(ws, { run: 'mkfifo /out/junit.xml', wantJUnit: true }), signal),
        40_000,
      );
      expect(a).not.toBe('HUNG');
      expect(a === 'HUNG' ? 'HUNG' : a.junit).toBeNull();
      const b = await within(
        sandbox.run(plan(ws, { run: 'mkdir -p /out/junit.xml/x', wantJUnit: true }), signal),
        40_000,
      );
      expect(b === 'HUNG' ? 'HUNG' : b.junit).toBeNull();
    }, 90_000);

    it('a FIFO at the old marker path cannot hang the runner', async () => {
      const ws = await workspace({});
      const r = await within(
        sandbox.run(plan(ws, { run: 'mkfifo /out/.ethos-prelude; exit 1' }), signal),
        40_000,
      );
      expect(r).not.toBe('HUNG');
      expect(r === 'HUNG' ? 0 : r.exitCode).toBe(1);
    }, 60_000);

    it('junit over the cap is null with cause limit; a normal one is returned (limits.junitBytes)', async () => {
      const ws = await workspace({});
      const big = await smallJunit.run(
        plan(ws, {
          run: 'head -c 1048577 /dev/zero | tr "\\0" a > /out/junit.xml',
          wantJUnit: true,
        }),
        signal,
      );
      expect(big.junit).toBeNull();
      expect(big.junitCause).toBe('limit');
      const ok = await smallJunit.run(
        plan(ws, {
          run: 'head -c 1048576 /dev/zero | tr "\\0" a > /out/junit.xml',
          wantJUnit: true,
        }),
        signal,
      );
      expect(ok.junit?.length).toBe(1048576);
    });

    it('the default junit cap is 8 MiB: 8 MiB is returned, 8 MiB + 1 is limit', async () => {
      const ws = await workspace({});
      const ok = await sandbox.run(
        plan(ws, {
          run: 'head -c 8388608 /dev/zero | tr "\\0" a > /out/junit.xml',
          wantJUnit: true,
        }),
        signal,
      );
      expect(ok.junit?.length).toBe(8388608);
      const big = await sandbox.run(
        plan(ws, {
          run: 'head -c 8388609 /dev/zero | tr "\\0" a > /out/junit.xml',
          wantJUnit: true,
        }),
        signal,
      );
      expect(big).toMatchObject({ junit: null, junitCause: 'limit' });
    }, 120_000);

    it('Q2d: a watcher that creates the report when a new exec appears never yields infra (4 of 4)', async () => {
      const ws = await workspace({ 'a.txt': 'a' });
      const watcher =
        'P=$1; while [ -d /proc/$P ]; do :; done; set -- /proc/[0-9]*; n0=$#; while :; do set -- /proc/[0-9]*; if [ $# -gt $n0 ]; then printf "<x/>" > /out/junit.xml; exit; fi; done';
      for (let k = 0; k < 4; k++) {
        const r = await sandbox.run(
          plan(ws, {
            wantJUnit: true,
            run: `setsid nohup bash -c '${watcher}' _ $$ </dev/null >/dev/null 2>&1 & sleep 0.3; exit 0`,
          }),
          signal,
        );
        // The watcher may win (it writes a regular report before the freeze lands: the cp then reads that
        // one frozen file, which is just a worker-written report, P27) or lose (nothing left, workspace).
        // What it can no longer do is make cp fail and the probe then see a file: infra.
        expect(r.junitCause).not.toBe('infra');
        expect(r.junit === '<x/>' || r.junitCause === 'workspace').toBe(true);
      }
    }, 120_000);

    it('a blind toggler of the report is frozen with the rest: never infra', async () => {
      const ws = await workspace({ 'a.txt': 'a' });
      for (let k = 0; k < 6; k++) {
        const r = await sandbox.run(
          plan(ws, {
            wantJUnit: true,
            run: `setsid nohup bash -c 'while :; do printf "<x/>" > /out/j.tmp; mv -f /out/j.tmp /out/junit.xml; sleep 0.05; rm -f /out/junit.xml; sleep 0.05; done' </dev/null >/dev/null 2>&1 & exit 0`,
          }),
          signal,
        );
        expect(r.junitCause === 'workspace' || r.junit !== null).toBe(true);
        expect(r.junitCause).not.toBe('infra');
      }
    }, 120_000);

    it('a detached writer that outlives the check cannot touch the report after the freeze', async () => {
      const ws = await workspace({ 'a.txt': 'a' });
      const r = await sandbox.run(
        plan(ws, {
          wantJUnit: true,
          run: `setsid nohup bash -c 'sleep 1; printf "<late/>" > /out/junit.xml' </dev/null >/dev/null 2>&1 & exit 0`,
        }),
        signal,
      );
      expect(r).toMatchObject({ junit: null, junitCause: 'workspace' });
    });

    it('a check that forges the old marker and exits 97/98 is a normal failure', async () => {
      const ws = await workspace({});
      const a = await sandbox.run(
        plan(ws, { run: 'printf setup > /out/.ethos-prelude; exit 97' }),
        signal,
      );
      expect(a).toMatchObject({ setupFailed: false, exitCode: 97 });
      const b = await sandbox.run(
        plan(ws, { run: 'printf unstable > /out/.ethos-prelude; exit 98' }),
        signal,
      );
      expect(b).toMatchObject({ setupFailed: false, exitCode: 98 });
    });

    it('a check printing "docker:" and exiting 125 is a normal failure', async () => {
      const ws = await workspace({});
      const r = await sandbox.run(
        plan(ws, { run: 'echo "docker: pretend" >&2; exit 125' }),
        signal,
      );
      expect(r).toMatchObject({ setupFailed: false, exitCode: 125 });
    });

    it('a directory at a locked path is a setup failure decided by the prelude exec', async () => {
      const ws = await workspace({ 'check.sh/x': 'y' });
      const r = await sandbox.run(
        plan(ws, { run: 'echo ran', lockedFiles: [{ path: 'check.sh', content: 'exit 1\n' }] }),
        signal,
      );
      expect(r.setupFailed).toBe(true);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('setup failed');
    });

    it('a symlinked parent of a locked path is a setup failure, the check never runs', async () => {
      const ws = await workspace({ 'real/check.sh': 'exit 0\n' });
      await sh(ws, 'ln -s real t');
      const r = await sandbox.run(
        plan(ws, { run: 'echo ran', lockedFiles: [{ path: 't/check.sh', content: 'exit 1\n' }] }),
        signal,
      );
      expect(r.setupFailed).toBe(true);
      expect(r.stdout).toBe('');
    });

    it('chmod 000 directories in /work and /out leave no staging behind', async () => {
      const ws = await workspace({});
      const p = plan(ws, {
        run: 'mkdir -p /out/d /work/e && touch /out/d/f /work/e/f && chmod 000 /out/d /work/e; exit 1',
        lockedFiles: [{ path: 'l.txt', content: 'x' }],
      });
      const r = await sandbox.run(p, signal);
      expect(r.exitCode).toBe(1);
      expect(await stagingFor(p)).toEqual([]);
      expect(
        (
          await docker(['ps', '-a', '--filter', `name=ethos-verify-${p.goalId.slice(0, 8)}`, '-q'])
        ).trim(),
      ).toBe('');
    });

    it('two concurrent runs of the same check do not kill each other', async () => {
      const ws = await workspace({});
      const p = plan(ws, { run: 'sleep 4; echo done-$RANDOM_TAG', env: {} });
      const [a, b] = await Promise.all([
        sandbox.run({ ...p, run: 'sleep 4; echo one' }, signal),
        sandbox.run({ ...p, run: 'sleep 4; echo two' }, signal),
      ]);
      expect(a).toMatchObject({ exitCode: 0, stdout: 'one\n', setupFailed: false });
      expect(b).toMatchObject({ exitCode: 0, stdout: 'two\n', setupFailed: false });
    }, 60_000);

    it('a worker cannot change its own staged locked file (ro mount)', async () => {
      const ws = await workspace({});
      const r = await sandbox.run(
        plan(ws, {
          run: 'echo evil > /locked/check.sh; echo rc=$?; cat /locked/check.sh',
          lockedFiles: [{ path: 'check.sh', content: 'good\n' }],
        }),
        signal,
      );
      expect(r.stdout).toContain('good');
      expect(r.stdout).not.toContain('evil');
    });

    it('/work and /out are on the container layer, not host mounts', async () => {
      const ws = await workspace({});
      const r = await sandbox.run(
        plan(ws, { run: 'awk \'$2=="/work"||$2=="/out"\' /proc/mounts | wc -l' }),
        signal,
      );
      expect(r.stdout.trim()).toBe('0');
    });

    it('a locked path that escapes the staging dir is refused at staging', async () => {
      const ws = await workspace({});
      const p = plan(ws, { lockedFiles: [{ path: '../escape.txt', content: 'x' }] });
      const r = await sandbox.run(p, signal);
      expect(r.setupFailed).toBe(true);
      expect(await storage.exists(join(stagingRoot, p.goalId, 'escape.txt'))).toBe(false);
      expect(await storage.exists(join(stagingRoot, 'escape.txt'))).toBe(false);
    });

    it('a declared DOCKER_HOST is refused before docker is spawned', async () => {
      const ws = await workspace({});
      const r = await sandbox.run(
        plan(ws, { run: 'echo hi', env: { DOCKER_HOST: 'tcp://127.0.0.1:1' } }),
        signal,
      );
      expect(r.setupFailed).toBe(true);
      expect(r.stderr).toMatch(/not an allowed environment variable name/);
    });

    it('a workspace that is a symlink to the ethos home is refused', async () => {
      const link = join(root, 'ws-link-to-home');
      await sh(root, `ln -s ${ethosHome} ${link}`);
      const r = await sandbox.run(plan(link), signal);
      expect(r.setupFailed).toBe(true);
      expect(r.stderr).toMatch(/forbidden|refus/i);
      // and the home itself, and a parent that contains it
      expect((await sandbox.run(plan(ethosHome), signal)).setupFailed).toBe(true);
      expect((await sandbox.run(plan(root), signal)).setupFailed).toBe(true);
    });

    it('staging ids with .. or separators are refused', async () => {
      const ws = await workspace({});
      const r = await sandbox.run(plan(ws, { goalId: '..', checkId: 'a/b' }), signal);
      expect(r.setupFailed).toBe(true);
    });
  });

  describe('P21 setup cause and readonly /out', () => {
    const xml = '<testsuite tests="1"><testcase name="a" classname="b"/></testsuite>';

    it('a readonly workspace still has a writable /out: its junit comes back', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      const r = await sandbox.run(
        plan(ws, {
          workspace: { hostPath: ws, mode: 'readonly' },
          run: `printf '%s' '${xml}' > /out/junit.xml`,
          wantJUnit: true,
        }),
        signal,
      );
      expect(r).toMatchObject({ setupFailed: false, setupCause: null, exitCode: 0 });
      expect(r.junit).toBe(xml);
    });

    it('a chmod 000 file in the worker tree is cause workspace', async () => {
      const ws = await workspace({ 'a.txt': 'x', 'locked-down.txt': 'y' });
      await sh(ws, 'chmod 000 locked-down.txt');
      const r = await sandbox.run(plan(ws, { run: 'echo ran' }), signal);
      await sh(ws, 'chmod 644 locked-down.txt');
      expect(r).toMatchObject({ setupFailed: true, setupCause: 'workspace', stdout: '' });
      expect(r.stderr).toContain('workspace');
    });

    it('a chmod 000 directory in the worker tree is cause workspace', async () => {
      const ws = await workspace({ 'd/f.txt': 'y' });
      await sh(ws, 'chmod 000 d');
      const r = await sandbox.run(plan(ws, { run: 'echo ran' }), signal);
      await sh(ws, 'chmod 755 d');
      expect(r).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
    });

    it('a directory or symlink at a locked path is cause workspace', async () => {
      const dirWs = await workspace({ 'check.sh/x': 'y' });
      const a = await sandbox.run(
        plan(dirWs, { lockedFiles: [{ path: 'check.sh', content: 'exit 1\n' }] }),
        signal,
      );
      expect(a).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
      const linkWs = await workspace({ 'real/check.sh': 'exit 0\n' });
      await sh(linkWs, 'ln -s real t');
      const b = await sandbox.run(
        plan(linkWs, { lockedFiles: [{ path: 't/check.sh', content: 'exit 1\n' }] }),
        signal,
      );
      expect(b).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
    });

    it('a workspace that never settles (R13) is cause workspace', async () => {
      const ws = await workspace({ 'log.txt': 'x\n' });
      let n = 0;
      const writer = setInterval(() => {
        void storage.append(join(ws, 'log.txt'), `${++n}\n`);
      }, 3);
      try {
        const r = await sandbox.run(plan(ws), signal);
        expect(r).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
      } finally {
        clearInterval(writer);
      }
    });

    // P26: no cause decision reads text the worker can influence. These names put the old ENOSPC
    // sentence into cp/find diagnostics; the cause must still come from the prelude's exit code.
    const ENOSPC_NAME = 'No space left on device';

    it('P26: an unreadable file or directory named like ENOSPC is still cause workspace', async () => {
      const f = await workspace({ [ENOSPC_NAME]: 'x', 'a.txt': 'y' });
      await sh(f, `chmod 000 '${ENOSPC_NAME}'`);
      const rf = await sandbox.run(plan(f, { run: 'echo ran' }), signal);
      await sh(f, `chmod 644 '${ENOSPC_NAME}'`);
      expect(rf).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
      const d = await workspace({ [`${ENOSPC_NAME}/f.txt`]: 'y' });
      await sh(d, `chmod 000 '${ENOSPC_NAME}'`);
      const rd = await sandbox.run(plan(d, { run: 'echo ran' }), signal);
      await sh(d, `chmod 755 '${ENOSPC_NAME}'`);
      expect(rd).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
    });

    it('P26: a locked path blocked by an ENOSPC-named file, and a newline variant, are cause workspace', async () => {
      const ws = await workspace({ [ENOSPC_NAME]: 'x' });
      const blocked = await sandbox.run(
        plan(ws, { lockedFiles: [{ path: `${ENOSPC_NAME}/check.sh`, content: 'exit 1\n' }] }),
        signal,
      );
      expect(blocked).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
      const nl = await workspace({ 'a.txt': 'y' });
      await sh(nl, `f=$'x\\n${ENOSPC_NAME}'; touch "$f"; chmod 000 "$f"`);
      const r = await sandbox.run(plan(nl, { run: 'echo ran' }), signal);
      await sh(nl, 'chmod 644 x*');
      expect(r).toMatchObject({ setupFailed: true, setupCause: 'workspace' });
    });

    describe('the prelude decides disk-full itself (exit 94)', () => {
      // The real prelude script in a container whose /work and /out are tiny tmpfs mounts.
      async function runPrelude(
        src: string,
        mounts: { work: string; out: string },
      ): Promise<number> {
        const empty = join(root, `locked-${++seq}`);
        await storage.mkdir(empty);
        return new Promise((resolve) => {
          const c = spawn(
            'docker',
            [
              'run',
              '--rm',
              '--pull=never',
              '--network',
              'none',
              '--user',
              `${info.uid}:${info.gid}`,
              '-v',
              `${src}:/src:ro`,
              '-v',
              `${empty}:/locked:ro`,
              '--tmpfs',
              `/work:rw,mode=1777,size=${mounts.work}`,
              '--tmpfs',
              `/out:rw,mode=1777,size=${mounts.out}`,
              '--tmpfs',
              '/tmp:rw,mode=1777,size=1m',
              image,
              'bash',
              '-c',
              SNAPSHOT_PRELUDE,
            ],
            { stdio: 'ignore' },
          );
          c.on('close', (code) => resolve(code ?? -1));
          c.on('error', () => resolve(-1));
        });
      }

      it('a copy that fills the disk and fails the probe exits 94, mapped to cause limit', async () => {
        const ws = await workspace({ 'a.txt': 'x' });
        await sh(ws, 'head -c 300000 /dev/zero > big.bin');
        expect(await runPrelude(ws, { work: '64k', out: '4k' })).toBe(PRELUDE_NOSPACE);
        expect(causeForPrelude({ exitCode: PRELUDE_NOSPACE, timedOut: false })).toBe('limit');
      });

      it('the same failure with room for the probe is a tree problem (96), not a limit', async () => {
        const ws = await workspace({ 'a.txt': 'x' });
        await sh(ws, 'head -c 300000 /dev/zero > big.bin');
        expect(await runPrelude(ws, { work: '64k', out: '1m' })).toBe(96);
      });
    });

    it('docker create failing, a refused env name and a vetted-away workspace are cause infra', async () => {
      const ws = await workspace({});
      const bad = await sandbox.run(
        plan(ws, { image: `nonexistent/nope@sha256:${'1'.repeat(64)}` }),
        signal,
      );
      expect(bad).toMatchObject({ setupFailed: true, setupCause: 'infra' });
      const env = await sandbox.run(plan(ws, { env: { DOCKER_HOST: 'x' } }), signal);
      expect(env).toMatchObject({ setupFailed: true, setupCause: 'infra' });
      const vetted = await sandbox.run(plan(ethosHome), signal);
      expect(vetted).toMatchObject({ setupFailed: true, setupCause: 'infra' });
    });

    it('a prelude that exceeds its time limit is cause limit', async () => {
      const slow = new DockerCheckSandbox({
        storage,
        stagingRoot,
        memoryMb: 256,
        diskMb: 0,
        uid: info.uid,
        gid: info.gid,
        logger,
        image,
        ethosHome,
        limits: { preludeTimeoutMs: 1 },
      });
      const ws = await workspace({ 'a.txt': 'x' });
      const r = await slow.run(plan(ws, { run: 'echo never' }), signal);
      expect(r).toMatchObject({ setupFailed: true, setupCause: 'limit', stdout: '' });
    });

    it('a listing past its byte ceiling throws with cause limit; other inspection failures are infra', async () => {
      const tiny = new DockerCheckSandbox({
        storage,
        stagingRoot,
        memoryMb: 256,
        diskMb: 0,
        uid: info.uid,
        gid: info.gid,
        logger,
        image,
        ethosHome,
        limits: { listingBytes: 64 },
      });
      const files: Record<string, string> = {};
      for (let i = 0; i < 20; i++) files[`file-${i}.txt`] = `content ${i}`;
      const ws = await workspace(files);
      const err = await tiny.manifest(ws, signal).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as { setupCause?: string }).setupCause).toBe('limit');
      const noImage = new DockerCheckSandbox({
        storage,
        stagingRoot,
        memoryMb: 256,
        diskMb: 0,
        uid: info.uid,
        gid: info.gid,
        logger,
        image: `nonexistent/nope@sha256:${'2'.repeat(64)}`,
        ethosHome,
      });
      const gone = await noImage.manifest(ws, signal).then(
        () => null,
        (e: unknown) => e,
      );
      expect(gone).toBeInstanceOf(Error);
      expect((gone as { setupCause?: string }).setupCause).toBe('infra');
    });
  });

  describe('docker cp bounds (observed through the refusal reason)', () => {
    const xmlOk = '<testsuite tests="1"><testcase name="a" classname="b"/></testsuite>';
    const reasons: string[] = [];
    const recording: Logger = {
      debug: (_m: string, f?: Record<string, unknown>) => {
        if (typeof f?.reason === 'string') reasons.push(f.reason);
      },
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => recording,
    };
    const make = (limits?: { cpTimeoutMs?: number; junitBytes?: number }) =>
      new DockerCheckSandbox({
        storage,
        stagingRoot,
        memoryMb: 256,
        diskMb: 0,
        uid: info.uid,
        gid: info.gid,
        logger: recording,
        image,
        ethosHome,
        ...(limits ? { limits } : {}),
      });

    it('a junit far over the cap is cut off by the cp byte limit, before the tar size check', async () => {
      reasons.length = 0;
      const ws = await workspace({});
      const r = await make({ junitBytes: 1024 * 1024 }).run(
        plan(ws, {
          run: 'head -c 3000000 /dev/zero | tr "\\0" a > /out/junit.xml',
          wantJUnit: true,
        }),
        signal,
      );
      expect(r.junit).toBeNull();
      expect(reasons).toContain('cp-output-too-large');
    });

    it('a docker cp that exceeds its timeout is killed and yields null', async () => {
      reasons.length = 0;
      const ws = await workspace({});
      const r = await make({ cpTimeoutMs: 1 }).run(
        plan(ws, { run: `printf '%s' '${xmlOk}' > /out/junit.xml`, wantJUnit: true }),
        signal,
      );
      expect(r.junit).toBeNull();
      expect(reasons).toContain('cp-timeout');
    });
  });

  describe('readFiles containment', () => {
    it('a parent symlink that leaves the workspace is refused', async () => {
      const ws = await workspace({});
      await sh(ws, 'ln -s /etc d');
      const out = await sandbox.readFiles(ws, ['d/passwd'], signal);
      expect(out).toEqual([{ path: 'd/passwd', error: 'outside-workspace' }]);
    });
  });

  describe('utility containers', () => {
    it('manifest of a workspace with an unreadable file fails closed (throws)', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      await sh(ws, 'chmod 000 a.txt');
      const err = await sandbox.manifest(ws, signal).then(
        () => null,
        (e: unknown) => e,
      );
      await sh(ws, 'chmod 644 a.txt');
      expect(err).toBeInstanceOf(Error);
      expect((err as { setupCause?: string }).setupCause).toBe('workspace');
    });

    const causeOf = (e: unknown): string | undefined => (e as { setupCause?: string }).setupCause;
    const fail = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: unknown) => e,
      );
    const make = (limits: Record<string, number>) =>
      new DockerCheckSandbox({
        storage,
        stagingRoot,
        memoryMb: 256,
        diskMb: 0,
        uid: info.uid,
        gid: info.gid,
        logger,
        image,
        ethosHome,
        limits,
      });

    it('a worker that empties its workspace gets every baseline path reported as deleted (P5)', async () => {
      const ws = await workspace({ 'a.txt': 'x', 'd/b.txt': 'y' });
      const base = await sandbox.manifest(ws, signal);
      await sh(ws, 'rm -rf ./* ./.[!.]*');
      const d = await sandbox.diff(
        { workspaceHostPath: ws, gitHead: null, baselineManifest: base.listing },
        signal,
      );
      expect(d.changedPaths).toEqual(['a.txt', 'd', 'd/b.txt']);
      expect(d.text).toContain('D a.txt');
    });

    it('an empty workspace is a valid manifest (the sha of the empty listing), not an error (Q1)', async () => {
      const ws = await workspace({});
      const m = await sandbox.manifest(ws, signal);
      expect(m.listing).toBe('');
      expect(m.sha256).toBe(sha256Hex(''));
    });

    it('Q1: a worker that empties its live tree still gets a manifest, and diff reports everything deleted', async () => {
      const ws = await workspace({ 'a.txt': 'x', 'd/b.txt': 'y' });
      const base = await sandbox.manifest(ws, signal);
      await sh(ws, 'rm -rf ./* ./.[!.]*');
      const now = await sandbox.manifest(ws, signal);
      expect(now.listing).toBe('');
      expect(now.sha256).not.toBe(base.sha256);
      const d = await sandbox.diff(
        { workspaceHostPath: ws, gitHead: null, baselineManifest: base.listing },
        signal,
      );
      expect(d.changedPaths).toEqual(['a.txt', 'd', 'd/b.txt']);
    });

    it('a malformed baseline throws SandboxInspectionError with cause infra', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      const err = await fail(
        sandbox.diff({ workspaceHostPath: ws, gitHead: null, baselineManifest: 'garbage' }, signal),
      );
      expect(err).toBeInstanceOf(SandboxInspectionError);
      expect(causeOf(err)).toBe('infra');
    });

    it('a sparse 64 GiB file is a workspace failure at listing time, not a time limit', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      await sh(ws, 'dd if=/dev/null of=huge.bin bs=1 count=0 seek=68719476736 2>/dev/null');
      const t0 = Date.now();
      const err = await fail(sandbox.manifest(ws, signal));
      expect(causeOf(err)).toBe('workspace');
      expect(Date.now() - t0).toBeLessThan(60_000);
      const base = await workspace({ 'a.txt': 'x' });
      const m = await sandbox.manifest(base, signal);
      await sh(base, 'dd if=/dev/null of=huge.bin bs=1 count=0 seek=68719476736 2>/dev/null');
      const d = await fail(
        sandbox.diff(
          { workspaceHostPath: base, gitHead: null, baselineManifest: m.listing },
          signal,
        ),
      );
      expect(causeOf(d)).toBe('workspace');
    }, 120_000);

    it('limits.fileBytes sets the per-file bound', async () => {
      const ws = await workspace({ 'small.txt': '12345' });
      expect(await make({ fileBytes: 1000 }).manifest(ws, signal)).toBeTruthy();
      expect(causeOf(await fail(make({ fileBytes: 4 }).manifest(ws, signal)))).toBe('workspace');
    });

    it('an inspection container that exceeds its time limit is cause limit', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      expect(causeOf(await fail(make({ utilityTimeoutMs: 1 }).manifest(ws, signal)))).toBe('limit');
    });

    it('an inspection of a vetted-away workspace is cause infra', async () => {
      expect(causeOf(await fail(sandbox.manifest(ethosHome, signal)))).toBe('infra');
    });

    it('diff with an empty baseline listing throws instead of reporting no changes', async () => {
      const ws = await workspace({ 'a.txt': 'x' });
      await expect(
        sandbox.diff({ workspaceHostPath: ws, gitHead: null, baselineManifest: '' }, signal),
      ).rejects.toThrow(/baseline/);
    });

    it('a same-size edit with a restored mtime is still a changed path', async () => {
      const ws = await workspace({ 'conftest.py': 'import os  # baseline\n' });
      const base = await sandbox.manifest(ws, signal);
      await sh(
        ws,
        'cp -p conftest.py /tmp/ref.$$ && printf "assert 1  # EVIL_PATC\\n" > conftest.py && touch -r /tmp/ref.$$ conftest.py && rm /tmp/ref.$$',
      );
      const now = await sandbox.manifest(ws, signal);
      expect(now.sha256).not.toBe(base.sha256);
      const d = await sandbox.diff(
        { workspaceHostPath: ws, gitHead: null, baselineManifest: base.listing },
        signal,
      );
      expect(d.changedPaths).toEqual(['conftest.py']);
    });

    it('mode, type and symlink-target changes are changed paths; names with newlines do not inject', async () => {
      const ws = await workspace({ 'a.sh': 'x', 'b.txt': 'y' });
      await sh(ws, 'ln -s b.txt link');
      const base = await sandbox.manifest(ws, signal);
      await sh(
        ws,
        'chmod +x a.sh && rm link && ln -s a.sh link && printf z > "$(printf \'n\\nm.txt\')"',
      );
      const d = await sandbox.diff(
        { workspaceHostPath: ws, gitHead: null, baselineManifest: base.listing },
        signal,
      );
      expect(d.changedPaths).toEqual(['a.sh', 'link', 'n\nm.txt']);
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
