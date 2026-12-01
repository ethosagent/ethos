import { describe, expect, it } from 'vitest';
import { contextHash, contextHashes } from '../context-hash';

const suite = { suiteId: 's', version: 'v1', personalityId: 'sage' };

describe('contextHash', () => {
  it('changes with each part and split, ignores model order', () => {
    const base = contextHash(suite, 'train', { evalMode: 'dry', modelIds: ['a', 'b'] });
    expect(contextHash(suite, 'train', { evalMode: 'dry', modelIds: ['b', 'a'] })).toBe(base);
    const others = [
      contextHash(suite, 'heldout', { evalMode: 'dry', modelIds: ['a', 'b'] }),
      contextHash(suite, 'train', { evalMode: 'sandbox', modelIds: ['a', 'b'] }),
      contextHash(suite, 'train', { evalMode: 'dry', modelIds: ['a'] }),
      contextHash({ ...suite, version: 'v2' }, 'train', { evalMode: 'dry', modelIds: ['a', 'b'] }),
      contextHash(suite, 'train', { evalMode: 'dry', modelIds: ['a', 'b'], playbookHash: 'p' }),
    ];
    expect(new Set([base, ...others]).size).toBe(6);
  });
});

describe('contextHashes', () => {
  it('equals contextHash for each split', () => {
    const parts = { evalMode: 'dry', modelIds: ['a'] };
    expect(contextHashes('v1', parts)).toEqual({
      train: contextHash(suite, 'train', parts),
      heldout: contextHash(suite, 'heldout', parts),
    });
  });
});
