import { describe, expect, it } from 'vitest';
import {
  loadHintsDismissed,
  loadTourStep,
  type StorageLike,
  saveHintsDismissed,
  saveTourStep,
} from '../safe-storage';

function memory(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

const throwing: () => StorageLike = () => {
  throw new Error('SecurityError');
};
const throwingOps: StorageLike = {
  getItem: () => {
    throw new Error('denied');
  },
  setItem: () => {
    throw new Error('quota');
  },
};

describe('safe-storage (TR-7, NV-8)', () => {
  it('round-trips the hints flag and the tour step', () => {
    const store = memory();
    expect(loadHintsDismissed(() => store)).toBe(false);
    expect(saveHintsDismissed(() => store)).toBe(true);
    expect(loadHintsDismissed(() => store)).toBe(true);

    expect(loadTourStep(() => store)).toBeNull();
    expect(saveTourStep(() => store, 6)).toBe(true);
    expect(loadTourStep(() => store)).toBe(6);
  });

  it('falls back to defaults when the storage accessor throws', () => {
    expect(loadHintsDismissed(throwing)).toBe(false);
    expect(loadTourStep(throwing)).toBeNull();
    expect(saveHintsDismissed(throwing)).toBe(false);
    expect(saveTourStep(throwing, 3)).toBe(false);
  });

  it('falls back to defaults when getItem or setItem throws', () => {
    expect(loadHintsDismissed(() => throwingOps)).toBe(false);
    expect(loadTourStep(() => throwingOps)).toBeNull();
    expect(saveTourStep(() => throwingOps, 3)).toBe(false);
  });

  it('falls back when storage is unavailable (null)', () => {
    expect(loadHintsDismissed(() => null)).toBe(false);
    expect(saveHintsDismissed(() => null)).toBe(false);
  });

  it('falls back when the stored value is malformed or the wrong type', () => {
    for (const raw of ['not json', '"yes"', '7', 'null', '{}', '']) {
      expect(loadHintsDismissed(() => memory({ 'ethos-guide:hints-dismissed': raw }))).toBe(false);
    }
    for (const raw of ['not json', '"3"', '-1', '2.5', 'true', 'null', '1e999', '']) {
      expect(loadTourStep(() => memory({ 'ethos-guide:tour-step': raw }))).toBeNull();
    }
  });
});
