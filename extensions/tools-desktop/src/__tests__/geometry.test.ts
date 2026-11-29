import { describe, expect, it } from 'vitest';
import { DesktopError } from '../errors';

const codeOf = (e: unknown): string | undefined =>
  e instanceof DesktopError ? e.desktopCode : undefined;

import { createScreenGeometry } from '../geometry';

describe('ScreenGeometry', () => {
  it('is the identity at 1280x800', () => {
    const g = createScreenGeometry({ screenW: 1280, screenH: 800, imageW: 1280, imageH: 800 });
    for (const p of [
      { x: 0, y: 0 },
      { x: 640, y: 400 },
      { x: 1279, y: 799 },
    ]) {
      expect(g.toScreen(p)).toEqual(p);
      expect(g.toImage(p)).toEqual(p);
    }
  });

  it('maps a 1920x1080 screen to a 1280x720 image and round-trips corners and centre', () => {
    const g = createScreenGeometry({ screenW: 1920, screenH: 1080, imageW: 1280, imageH: 720 });
    expect(g.toScreen({ x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    expect(g.toScreen({ x: 1279, y: 719 })).toEqual({ x: 1919, y: 1079 });
    for (const p of [
      { x: 0, y: 0 },
      { x: 1279, y: 719 },
      { x: 640, y: 360 },
      { x: 0, y: 719 },
      { x: 1279, y: 0 },
    ]) {
      expect(g.toImage(g.toScreen(p))).toEqual(p);
    }
  });

  it('refuses out-of-range input with input_invalid and never clamps', () => {
    const g = createScreenGeometry({ screenW: 1920, screenH: 1080, imageW: 1280, imageH: 720 });
    for (const p of [
      { x: -1, y: 0 },
      { x: 1280, y: 0 },
      { x: 0, y: 720 },
      { x: Number.NaN, y: 1 },
      { x: 1, y: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => g.toScreen(p)).toThrowError(DesktopError);
      try {
        g.toScreen(p);
      } catch (e) {
        expect(codeOf(e)).toBe('input_invalid');
        expect(e instanceof DesktopError ? e.code : undefined).toBe('INVALID_INPUT');
      }
    }
    expect(() => g.toImage({ x: 1920, y: 0 })).toThrowError(DesktopError);
    expect(() => g.toImage({ x: 0, y: -1 })).toThrowError(DesktopError);
  });

  it('maps 0-999 normalized coordinates to image space and back', () => {
    const g = createScreenGeometry({ screenW: 1280, screenH: 800, imageW: 1280, imageH: 800 });
    expect(g.fromNormalized({ x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    expect(g.fromNormalized({ x: 999, y: 999 })).toEqual({ x: 1279, y: 799 });
    expect(g.fromNormalized({ x: 500, y: 500 })).toEqual({ x: 640, y: 400 });
    expect(g.toNormalized({ x: 1279, y: 799 })).toEqual({ x: 999, y: 999 });
    expect(g.toNormalized({ x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    expect(() => g.fromNormalized({ x: 1000, y: 0 })).toThrowError(DesktopError);
    expect(() => g.fromNormalized({ x: 0, y: -1 })).toThrowError(DesktopError);
  });

  it('rejects a degenerate geometry', () => {
    expect(() => createScreenGeometry({ screenW: 0, screenH: 800, imageW: 1, imageH: 1 })).toThrow(
      DesktopError,
    );
  });
});
