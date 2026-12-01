import { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { VariantBlobs } from '../blobs';
import { sha256Hex } from '../manifest';

function store() {
  const m = new Map<string, string>();
  return {
    m,
    put: async (c: string) => {
      m.set(sha256Hex(c), c);
      return sha256Hex(c);
    },
    get: async (h: string) => m.get(h) ?? null,
    has: async (h: string) => m.has(h),
    hash: (c: string) => sha256Hex(c),
  };
}

describe('VariantBlobs', () => {
  it('hashesOf does not write; put does; load round-trips; null stays null', async () => {
    const s = store();
    const b = new VariantBlobs(s);
    const files = { 'SOUL.md': 'a', 'toolset.yaml': null };
    const hashes = b.hashesOf(files);
    expect(s.m.size).toBe(0);
    expect(hashes['SOUL.md']).toBe(sha256Hex('a'));
    expect(await b.put(files)).toEqual(hashes);
    expect(await b.load(hashes)).toEqual(files);
  });

  it('load fails loudly on a missing blob', async () => {
    const b = new VariantBlobs(store());
    const err = await b.load({ 'SOUL.md': 'f'.repeat(64) } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    expect((err as EthosError).code).toBe('FILE_NOT_FOUND');
    expect((err as EthosError).message).toMatch(/blob/);
  });

  it('materialize maps files to absolute shadows, null = hidden', async () => {
    const b = new VariantBlobs(store());
    const v = await b.materialize({
      variantId: 'v',
      personalityId: 'sage',
      personalityDir: '/h/personalities/sage',
      files: { 'SOUL.md': 'a', 'skills/x.md': null },
    });
    expect(v.shadows).toEqual([
      { path: '/h/personalities/sage/SOUL.md', content: 'a' },
      { path: '/h/personalities/sage/skills/x.md', content: null },
    ]);
  });
});
