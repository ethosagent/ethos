import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { createDesktopRecorder, framePathFor, redactArgs } from '../recorder';
import { MemoryStepStore } from './helpers/rig';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function make(frames = true, now = () => 5000) {
  const store = new MemoryStepStore();
  const storage = new InMemoryStorage();
  const recorder = createDesktopRecorder({ store, storage, rootDir: '/data', frames, now });
  return { store, storage, recorder };
}

const base = {
  sessionId: 's1',
  runSeq: 2,
  step: 7,
  tool: 'desktop_click',
  effect: 'none',
  guarded: false,
};

describe('DesktopRecorder', () => {
  it('writes the frame as bytes under desktop/recordings/<hash>/<run>/<step>.png and records the path', async () => {
    const { store, storage, recorder } = make();
    const row = await recorder.appendStep({ ...base, args: { x: 1 }, frame: PNG });
    const rel = framePathFor('s1', 2, 7);
    expect(rel).toMatch(/^desktop\/recordings\/[0-9a-f]{16}\/2\/7\.png$/);
    expect(row.framePath).toBe(rel);
    expect(store.rows[0]?.framePath).toBe(rel);
    expect(await storage.readBytes(`/data/${rel}`)).toEqual(PNG);
  });

  it('a refused duplicate row never overwrites the earlier frame', async () => {
    const { store, storage, recorder } = make();
    const first = new Uint8Array([1, 1, 1]);
    await recorder.appendStep({ ...base, args: {}, frame: first });
    store.appendStep = async () => {
      throw new Error('UNIQUE constraint failed');
    };
    await expect(
      recorder.appendStep({ ...base, args: {}, frame: new Uint8Array([9, 9, 9]) }),
    ).rejects.toThrow();
    const kept = await storage.readBytes(`/data/${framePathFor('s1', 2, 7)}`);
    expect([...(kept ?? [])]).toEqual([1, 1, 1]);
  });

  it('a failed frame write records the row with a null frame path', async () => {
    const { store, storage, recorder } = make();
    storage.write = async () => {
      throw new Error('disk full');
    };
    const row = await recorder.appendStep({ ...base, args: {}, frame: PNG });
    expect(row.framePath).toBeNull();
    expect(store.rows[0]?.framePath).toBeNull();
  });

  it('with frames false keeps the row and stores a null frame path', async () => {
    const { store, storage, recorder } = make(false);
    await recorder.appendStep({ ...base, args: {}, frame: PNG });
    expect(store.rows[0]?.framePath).toBeNull();
    expect(await storage.exists(`/data/${framePathFor('s1', 2, 7)}`)).toBe(false);
  });

  it('prune deletes rows and frames, and a missing frame does not throw', async () => {
    let t = 1000;
    const { store, storage, recorder } = make(true, () => t);
    await recorder.appendStep({ ...base, step: 1, args: {}, frame: PNG });
    t = 9000;
    await recorder.appendStep({ ...base, step: 2, args: {}, frame: PNG });
    await storage.remove(`/data/${framePathFor('s1', 2, 1)}`);
    expect(await recorder.prune(5000)).toBe(1);
    expect(store.rows.map((r) => r.step)).toEqual([2]);
    expect(await storage.exists(`/data/${framePathFor('s1', 2, 2)}`)).toBe(true);
  });

  it('records an API-key-shaped desktop_type text as [n chars], and still writes the frame', async () => {
    const { store, recorder } = make();
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    expect(secret).toHaveLength(40);
    await recorder.appendStep({
      ...base,
      tool: 'desktop_type',
      args: { text: secret, x: 4 },
      frame: PNG,
    });
    const row = store.rows[0];
    expect(row?.argsJson).toContain('[40 chars]');
    expect(row?.argsJson).not.toContain(secret);
    expect(row?.framePath).not.toBeNull();
  });

  it('keeps ordinary typed text and redacts secrets elsewhere in args', () => {
    expect(redactArgs('desktop_type', { text: 'hello world' })).toBe('{"text":"hello world"}');
    expect(redactArgs('desktop_key', { keys: `ghp_${'a1B2'.repeat(9)}` })).not.toContain(
      'a1B2a1B2',
    );
  });
});
