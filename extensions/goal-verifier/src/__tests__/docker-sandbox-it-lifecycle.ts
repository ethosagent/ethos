import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { docker, type Harness, sh, within } from './docker-sandbox-it-support';

export function lifecycleTests(h: Harness): void {
  const {
    storage,
    root,
    stagingRoot,
    ethosHome,
    sandbox,
    smallJunit,
    signal,
    workspace,
    plan,
    stagingFor,
  } = h;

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

    // D1 rule 12: the freezer is a bash exec the worker can race. A watcher that SIGTERMs any process whose
    // cmdline names the freeze used to yield exit 143 -> 'infra'. The freezer now kills first and is builtins
    // only; whatever the watcher does, the cause is never docker's.
    it('a SIGTERM watcher aimed at the freezer never yields infra', async () => {
      const ws = await workspace({ 'a.txt': 'a' });
      const watcher =
        'while :; do for d in /proc/[0-9]*; do read -r -d "" c < $d/cmdline 2>/dev/null; case "$c" in *"kill -KILL"*) kill -TERM ${d#/proc/} 2>/dev/null;; esac; done; done';
      for (let k = 0; k < 3; k++) {
        const r = await sandbox.run(
          plan(ws, {
            wantJUnit: true,
            run: `setsid nohup bash -c '${watcher}' </dev/null >/dev/null 2>&1 & sleep 0.3; exit 0`,
          }),
          signal,
        );
        expect(r.junitCause).not.toBe('infra');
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
}
