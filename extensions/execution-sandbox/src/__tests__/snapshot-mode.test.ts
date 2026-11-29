import { describe, expect, it } from 'vitest';
import { chooseSnapshotMode } from '../snapshot-mode';

describe('chooseSnapshotMode (plan 07 D8)', () => {
  it('memory provider, no secret epoch → memory', () => {
    expect(chooseSnapshotMode({ hibernate: 'memory', secretEpoch: 0 })).toBe('memory');
  });
  it('memory provider after a secret epoch → filesystem (no secret in a memory snapshot)', () => {
    expect(chooseSnapshotMode({ hibernate: 'memory', secretEpoch: 1 })).toBe('filesystem');
  });
  it('filesystem provider → filesystem', () => {
    expect(chooseSnapshotMode({ hibernate: 'filesystem', secretEpoch: 0 })).toBe('filesystem');
    expect(chooseSnapshotMode({ hibernate: 'filesystem', secretEpoch: 1 })).toBe('filesystem');
  });
  it('a provider that cannot hibernate → null (the manager does not hibernate)', () => {
    expect(chooseSnapshotMode({ hibernate: 'none', secretEpoch: 0 })).toBeNull();
  });
});
