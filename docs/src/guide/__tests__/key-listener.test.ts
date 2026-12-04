import { describe, expect, it, vi } from 'vitest';
import {
  createKeyListener,
  type GuideKeyDeps,
  inDocSearch,
} from '../../components/Guide/use-guide-env';

// The bubble-phase Escape listener must leave the DocSearch modal's keys alone.

const inside = { closest: (sel: string) => (sel === '.DocSearch-Container' ? {} : null) };
const outside = { closest: () => null };

function setup() {
  const dispatch = vi.fn();
  const deps: GuideKeyDeps = {
    tourRunning: true,
    handle: null,
    depth: 1,
    dispatch,
    focusSearch: vi.fn(),
    showHints: vi.fn(),
  };
  const listener = createKeyListener({ current: deps });
  const press = (key: string, target: unknown) =>
    listener({ key, target, preventDefault: vi.fn() } as unknown as KeyboardEvent);
  return { dispatch, press };
}

describe('inDocSearch', () => {
  it('is true only for a target inside .DocSearch-Container', () => {
    expect(inDocSearch(inside)).toBe(true);
    expect(inDocSearch(outside)).toBe(false);
    expect(inDocSearch(null)).toBe(false);
    expect(inDocSearch({})).toBe(false);
  });
});

describe('createKeyListener', () => {
  it('ignores Escape (and every other key) that comes from the DocSearch modal', () => {
    const { dispatch, press } = setup();
    press('Escape', inside);
    press('ArrowRight', inside);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('still handles Escape elsewhere', () => {
    const { dispatch, press } = setup();
    press('Escape', outside);
    expect(dispatch).toHaveBeenCalledWith({ type: 'esc' });
  });
});
