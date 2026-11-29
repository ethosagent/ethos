// Plan 08 S15 — the five sandbox policy keys are live: a `config.yaml` save
// reaches the reapers within one 60 s tick, through `Storage.mtime` + a re-parse.
import { join } from 'node:path';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it, vi } from 'vitest';
import { createSandboxPolicySource, policyOf, SANDBOX_POLICY_TICK_MS } from '../sandbox-policy';

const DIR = '/state';
const PATH = join(DIR, 'config.yaml');
const base = ['provider: ollama', 'model: m', 'personality: p'];

async function write(storage: InMemoryStorage, ...lines: string[]) {
  await storage.write(PATH, [...base, ...lines].join('\n'));
}

describe('sandbox policy source', () => {
  it('starts from the loaded config with every default applied', () => {
    const storage = new InMemoryStorage();
    const src = createSandboxPolicySource({
      storage,
      configPath: PATH,
      initial: { idleMinutes: 7 },
    });
    expect(src.get()).toEqual({
      idleMinutes: 7,
      backstopExtraMinutes: 5,
      retainHours: 24,
      snapshotTtlHours: 168,
      maxCostUsd: undefined,
      activityBufferLines: 500,
    });
  });

  it('picks up a save on the next refresh, and only when the mtime moved', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(DIR);
    await write(storage, 'execution.sandbox.idleMinutes: 5');
    const src = createSandboxPolicySource({ storage, configPath: PATH, initial: undefined });
    expect(await src.refresh()).toBe(false);

    await new Promise((r) => setTimeout(r, 5));
    await write(
      storage,
      'execution.sandbox.idleMinutes: 3',
      'execution.sandbox.backstopExtraMinutes: 9',
      'execution.sandbox.retainHours: 0',
      'execution.sandbox.snapshotTtlHours: 12',
      'execution.sandbox.maxCostUsd: 1.5',
      'execution.sandbox.activity.bufferLines: 50',
    );
    expect(await src.refresh()).toBe(true);
    expect(src.get()).toEqual({
      idleMinutes: 3,
      backstopExtraMinutes: 9,
      retainHours: 0,
      snapshotTtlHours: 12,
      maxCostUsd: 1.5,
      activityBufferLines: 50,
    });
    // Unchanged file → no re-parse, no change.
    expect(await src.refresh()).toBe(false);
  });

  it('seeds the mtime at creation: the file the process booted with is not re-read', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(DIR);
    await write(storage, 'execution.sandbox.idleMinutes: 9');
    const read = vi.spyOn(storage, 'read');
    const src = createSandboxPolicySource({
      storage,
      configPath: PATH,
      initial: { idleMinutes: 9 },
    });
    expect(await src.refresh()).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('removing a key returns it to its default (maxCostUsd unset again)', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(DIR);
    await write(storage, 'execution.sandbox.maxCostUsd: 2');
    const src = createSandboxPolicySource({
      storage,
      configPath: PATH,
      initial: { maxCostUsd: 2 },
    });
    await src.refresh();
    await new Promise((r) => setTimeout(r, 5));
    await write(storage);
    await src.refresh();
    expect(src.get().maxCostUsd).toBeUndefined();
  });

  it('keeps the last good policy when the file is missing', async () => {
    const storage = new InMemoryStorage();
    const src = createSandboxPolicySource({
      storage,
      configPath: PATH,
      initial: { idleMinutes: 9 },
    });
    expect(await src.refresh()).toBe(false);
    expect(src.get().idleMinutes).toBe(9);
  });

  it('the tick is the 60 s reaper tick', () => {
    expect(SANDBOX_POLICY_TICK_MS).toBe(60_000);
  });

  it('policyOf derives the snapshot TTL from retainHours', () => {
    expect(policyOf({ retainHours: 2 }).snapshotTtlHours).toBe(14);
  });

  it('policyOf carries activityBufferLines (default 500, clamped to 50-5000)', () => {
    expect(policyOf(undefined).activityBufferLines).toBe(500);
    expect(policyOf({ activity: { bufferLines: 800 } }).activityBufferLines).toBe(800);
  });
});
