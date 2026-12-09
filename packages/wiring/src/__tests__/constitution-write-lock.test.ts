// The constitution block writer runs its whole read-splice-write under a cross-process lock
// (`writeConstitutionBlockLocked`), so two writers cannot interleave and a held lock is waited for.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireSentinelLock } from '../backup/sentinel-lock';
import { constitutionLockPath, writeConstitutionBlockLocked } from '../constitution-write-lock';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ethos-constitution-lock-'));
  path = join(dir, 'constitution.yaml');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('writeConstitutionBlockLocked', () => {
  it('two concurrent writers of two blocks lose neither, and the lock is released', async () => {
    const storage = new FsStorage();
    const [a, b] = await Promise.all([
      writeConstitutionBlockLocked(storage, path, 'missions', { enabled: true }),
      writeConstitutionBlockLocked(storage, path, 'initiatives', { enabled: true }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    const text = (await storage.read(path)) ?? '';
    expect(text).toContain('missions:');
    expect(text).toContain('initiatives:');
    expect(await storage.exists(constitutionLockPath(path))).toBe(false);
  });

  it('waits for another process holding the lock, then writes', async () => {
    const storage = new FsStorage();
    const release = await acquireSentinelLock({
      lockPath: constitutionLockPath(path),
      timeoutMs: 0,
      retryMs: 10,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    let done = false;
    const writing = writeConstitutionBlockLocked(storage, path, 'missions', { enabled: true }).then(
      (r) => {
        done = true;
        return r;
      },
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(done).toBe(false);
    expect(await storage.exists(path)).toBe(false);
    release();
    expect((await writing).ok).toBe(true);
    expect(await storage.exists(path)).toBe(true);
  });

  it('a held lock past the wait is a typed busy result, writes nothing, and leaves the holder', async () => {
    const storage = new FsStorage();
    const release = await acquireSentinelLock({
      lockPath: constitutionLockPath(path),
      timeoutMs: 0,
      retryMs: 10,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    const res = await writeConstitutionBlockLocked(
      storage,
      path,
      'missions',
      { enabled: true },
      undefined,
      60,
    );
    expect(res).toMatchObject({ ok: false, busy: true });
    expect(res.ok === false && res.error).toContain('Another Ethos process is saving');
    expect(await storage.exists(path)).toBe(false);
    expect(await storage.exists(constitutionLockPath(path))).toBe(true);
    release();
    // The in-process queue was released: the next save goes through.
    expect(
      (await writeConstitutionBlockLocked(storage, path, 'missions', { enabled: true })).ok,
    ).toBe(true);
  });

  it('the lock path is the constitution path plus .lock', () => {
    expect(constitutionLockPath('/x/constitution.yaml')).toBe('/x/constitution.yaml.lock');
  });
});
