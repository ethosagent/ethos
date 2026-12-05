import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { Logger } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  causeForPrelude,
  DockerCheckSandbox,
  PRELUDE_NOSPACE,
  SNAPSHOT_PRELUDE,
} from '../docker-sandbox';
import { type Harness, image, logger, sh } from './docker-sandbox-it-support';

export function setupCauseTests(h: Harness): void {
  const { storage, root, stagingRoot, info, ethosHome, sandbox, signal, workspace, plan, nextSeq } =
    h;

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
        const empty = join(root, `locked-${nextSeq()}`);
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
}
