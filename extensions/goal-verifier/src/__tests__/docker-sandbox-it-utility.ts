import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical';
import { DockerCheckSandbox, SandboxInspectionError } from '../docker-sandbox';
import { type Harness, image, logger, sh } from './docker-sandbox-it-support';

export function utilityTests(h: Harness): void {
  const { storage, stagingRoot, info, ethosHome, sandbox, signal, workspace } = h;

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
}
