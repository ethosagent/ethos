import { splitOf } from '@ethosagent/eval-harness';
import { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { prepareSplitLockWrite } from '../commands/eval';

describe('prepareSplitLockWrite', () => {
  it('refuses when an existing value disagrees with splitOf', () => {
    const id = 'task/a';
    expect(splitOf(id)).toBe('train');
    expect(() => prepareSplitLockWrite([id], { [id]: 'heldout' })).toThrow(EthosError);
  });

  it('refuses when the lock still has a retired id', () => {
    expect(() => prepareSplitLockWrite([], { 'retired/task': 'train' })).toThrow(EthosError);
  });

  it('allows merge when only missing ids need adding', () => {
    const id = 'task/b';
    const merged = prepareSplitLockWrite([id], {});
    expect(merged[id]).toBe(splitOf(id));
  });
});
