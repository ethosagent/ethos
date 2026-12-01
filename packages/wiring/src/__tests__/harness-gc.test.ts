import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsContentStore } from '@ethosagent/cas-fs';
import {
  EVOLUTION_DB_RELATIVE,
  SQLiteEvolutionArchive,
  VariantBlobs,
} from '@ethosagent/harness-evolution';
import { serializeLivingSoul } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireEvolutionLock } from '../evolution';
import { createHarness, type HarnessDeps } from '../harness';

// Plan 05 Task G3: `ethos harness gc` removes only blobs no variant manifest names.

let home: string;
let blobRoot: string;
const SOUL = serializeLivingSoul({ core: 'Core.\n', expression: 'Be brief.\n', learningLog: [] });
const NOW = Date.parse('2026-12-01T12:00:00Z');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-harness-gc-'));
  const dir = join(home, 'personalities', 'coder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), SOUL);
  writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n');
  writeFileSync(join(dir, 'config.yaml'), 'name: Coder\nmodel: m\n');
  blobRoot = join(home, 'learning', 'evolution', 'blobs');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const settings = {
  enabled: true,
  personalities: ['coder'],
  evalMode: 'dry' as const,
  mutatorModel: '',
  maxGenerations: 1,
  childrenPerGeneration: 1,
  smokeTasks: 1,
  maxTrainTasks: 1,
  maxCostUsdPerGeneration: 1,
  maxCostUsdPerRun: 1,
  patience: 1,
  heldout: {
    perRun: 1,
    maxQueriesPerVersion: 1,
    minDelta: 0.03,
    minVerifiedShare: 0,
    maxCostRatio: 1.25,
  },
};

function harness(over: Partial<HarnessDeps> = {}) {
  return createHarness({
    settings,
    wiringConfig: {} as never,
    storage: new FsStorage(),
    dataDir: home,
    workingDir: home,
    log: { info() {}, warn() {}, error() {} } as never,
    personalityKind: async (id) => (id === 'coder' ? 'user' : null),
    createLLM: async () => {
      throw new Error('no LLM');
    },
    ...over,
  });
}

/** Stores an orphan blob (no variant names it) and backdates it past the grace window. */
async function orphan(text: string, ageMs = 3_600_000): Promise<string> {
  const store = new FsContentStore(blobRoot, new FsStorage());
  const hash = await store.put(text);
  const when = new Date(NOW - ageMs);
  utimesSync(join(blobRoot, hash.slice(0, 2), hash.slice(2)), when, when);
  return hash;
}
const has = (hash: string) => new FsContentStore(blobRoot, new FsStorage()).has(hash);

describe('harness gc', () => {
  it('dry run lists orphans and removes nothing; --apply removes only orphans', async () => {
    const h = harness();
    const root = await h.init('coder');
    const dead = await orphan('orphan one');
    const dead2 = await orphan('orphan two');
    const dry = await h.gc({ now: () => NOW });
    expect(dry).toMatchObject({ applied: false, removed: [dead, dead2].sort() });
    expect(dry.kept).toBeGreaterThanOrEqual(2);
    expect(await has(dead)).toBe(true);

    const done = await h.gc({ apply: true, now: () => NOW });
    expect(done).toMatchObject({ applied: true, removed: [dead, dead2].sort() });
    expect(await has(dead)).toBe(false);
    expect(await has(dead2)).toBe(false);
    // The root's own blobs survive, so it still loads and diffs.
    expect((await h.show(root.rootId)).files).toContain('SOUL.md');
    const again = await h.gc({ apply: true, now: () => NOW });
    expect(again.removed).toEqual([]);
    h.close();
  });

  it('keeps every referenced blob, whatever the variant status, and young orphans (grace)', async () => {
    const h = harness();
    await h.init('coder');
    const archive = new SQLiteEvolutionArchive(join(home, EVOLUTION_DB_RELATIVE));
    const blobs = new VariantBlobs(new FsContentStore(blobRoot, new FsStorage()));
    const manifest = await blobs.put({ 'SOUL.md': 'rejected child soul' });
    archive.insertVariant({
      id: 'rej',
      personalityId: 'coder',
      parentId: null,
      epoch: 0,
      origin: 'mutation',
      manifest,
      op: null,
      status: 'rejected',
      statusReason: 'worse',
      toolBucket: 0,
      promptBucket: 0,
      staticPromptBytes: 1,
      runId: null,
      generation: null,
      promotionState: 'none',
      candidateId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    archive.close();
    const fresh = await orphan('being written right now', 1_000);
    const r = await h.gc({ apply: true, now: () => NOW });
    expect(r.removed).toEqual([]);
    expect(r.skippedRecent).toBe(1);
    expect(await has(fresh)).toBe(true);
    expect(await has(manifest['SOUL.md'] ?? '')).toBe(true);
    h.close();
  });

  it('--apply refuses while a run holds the evolution lock; a dry run does not', async () => {
    const h = harness();
    await h.init('coder');
    const dead = await orphan('orphan');
    const lock = await acquireEvolutionLock(home, 'coder');
    expect(lock).not.toBeNull();
    await expect(h.gc({ apply: true, now: () => NOW })).rejects.toMatchObject({
      code: 'JOB_LOCK_FAILED',
    });
    expect(await has(dead)).toBe(true);
    expect((await h.gc({ now: () => NOW })).removed).toEqual([dead]);
    await lock?.release();
    expect((await h.gc({ apply: true, now: () => NOW })).removed).toEqual([dead]);
    h.close();
  });

  it('an orphan re-used by a later init survives: put is a no-op on an existing blob', async () => {
    const h = harness({ settings: { ...settings, personalities: ['coder', 'twin'] } });
    await h.init('coder');
    // Old orphan T whose bytes equal what `twin`'s toolset will be.
    const T = await orphan('- read_file\n');
    const dir = join(home, 'personalities', 'twin');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SOUL.md'), SOUL);
    writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n');
    writeFileSync(join(dir, 'config.yaml'), 'name: Twin\nmodel: m\n');
    const h2 = harness({
      settings: { ...settings, personalities: ['coder', 'twin'] },
      personalityKind: async () => 'user',
    });
    // A held lock on the not-yet-archived twin (union with settings) refuses --apply.
    const lock = await acquireEvolutionLock(home, 'twin');
    await expect(h2.gc({ apply: true, now: () => NOW })).rejects.toMatchObject({
      code: 'JOB_LOCK_FAILED',
    });
    // init refuses while someone holds that lock too.
    await expect(h2.init('twin')).rejects.toMatchObject({ code: 'JOB_LOCK_FAILED' });
    await lock?.release();
    await h2.init('twin');
    const r = await h2.gc({ apply: true, now: () => NOW });
    expect(r.removed).not.toContain(T);
    expect(await has(T)).toBe(true);
    h.close();
    h2.close();
  });

  it('is refused when evolution is off, and ignores files that are not blobs', async () => {
    const off = harness({ settings: { ...settings, enabled: false } });
    await expect(off.gc({})).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    off.close();
    const h = harness();
    await h.init('coder');
    mkdirSync(join(blobRoot, 'zz'), { recursive: true });
    writeFileSync(join(blobRoot, 'zz', 'not-a-blob.txt'), 'x');
    expect((await h.gc({ apply: true, now: () => NOW })).removed).toEqual([]);
    h.close();
  });
});
