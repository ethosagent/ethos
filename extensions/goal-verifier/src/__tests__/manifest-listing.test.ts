import { describe, expect, it } from 'vitest';
import { compareListings, parseListing, serializeListing } from '../manifest-listing';

const e = (path: string, over: Record<string, string> = {}) => ({
  path,
  type: 'f',
  mode: '644',
  size: '3',
  digest: 'a'.repeat(64),
  ...over,
});

describe('manifest listing', () => {
  it('round-trips, sorted, NUL separated, newline-safe', () => {
    const l = serializeListing([e('b'), e('a\nb'), e('a')]);
    expect(parseListing(l).map((x) => x.path)).toEqual(['a', 'a\nb', 'b']);
    expect(l.split('\0').length).toBe(3 * 5 + 1);
  });

  it('reports added, removed and every kind of change', () => {
    const base = serializeListing([
      e('same'),
      e('gone'),
      e('edit'),
      e('mode'),
      e('type'),
      e('lnk', { type: 'l', size: '', digest: 'x' }),
    ]);
    const now = serializeListing([
      e('same'),
      e('edit', { digest: 'b'.repeat(64) }),
      e('mode', { mode: '755' }),
      e('type', { type: 'l', size: '', digest: 'y' }),
      e('new'),
      e('lnk', { type: 'l', size: '', digest: 'z' }),
    ]);
    expect(compareListings(base, now)).toEqual([
      { kind: 'M', path: 'edit' },
      { kind: 'D', path: 'gone' },
      { kind: 'M', path: 'lnk' },
      { kind: 'M', path: 'mode' },
      { kind: 'A', path: 'new' },
      { kind: 'M', path: 'type' },
    ]);
  });

  it('an EMPTY current listing is a real state: every baseline path is deleted (Q1)', () => {
    const base = serializeListing([e('a'), e('d', { type: 'd' })]);
    expect(compareListings(base, '')).toEqual([
      { kind: 'D', path: 'a' },
      { kind: 'D', path: 'd' },
    ]);
    expect(() => compareListings(base, 'garbage')).toThrow(/malformed/);
  });

  it('an empty or malformed baseline throws, never "no changes"', () => {
    const now = serializeListing([e('a')]);
    expect(() => compareListings('', now)).toThrow(/baseline/);
    expect(() => compareListings('a\0f\0', now)).toThrow(/malformed/);
    expect(() => compareListings('no-trailing-nul', now)).toThrow(/malformed/);
  });
});
