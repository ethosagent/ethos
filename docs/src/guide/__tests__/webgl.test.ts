import { describe, expect, it } from 'vitest';
import { detectWebGL } from '../webgl';

describe('detectWebGL (ST-3)', () => {
  it('is false when no context can be created', () => {
    expect(detectWebGL(() => ({ getContext: () => null }))).toBe(false);
  });

  it('is true when a context is returned', () => {
    expect(detectWebGL(() => ({ getContext: () => ({}) }))).toBe(true);
  });

  it('tries webgl2 first, then webgl', () => {
    const asked: string[] = [];
    const ok = detectWebGL(() => ({
      getContext: (id: string) => {
        asked.push(id);
        return id === 'webgl' ? {} : null;
      },
    }));
    expect(ok).toBe(true);
    expect(asked).toEqual(['webgl2', 'webgl']);
  });

  it('is false when creating the canvas or the context throws', () => {
    expect(
      detectWebGL(() => {
        throw new Error('no document');
      }),
    ).toBe(false);
    expect(
      detectWebGL(() => ({
        getContext: () => {
          throw new Error('blocked');
        },
      })),
    ).toBe(false);
  });
});
