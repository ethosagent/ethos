import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical';
import { parseJUnit } from '../junit';
import { docker, type Harness } from './docker-sandbox-it-support';

export function basicTests(h: Harness): void {
  const { storage, sandbox, signal, workspace, plan, stagingFor } = h;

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
}
