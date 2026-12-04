import { DesktopError } from './errors';

export interface Point {
  x: number;
  y: number;
}

export interface ScreenGeometryInit {
  screenW: number;
  screenH: number;
  imageW: number;
  imageH: number;
}

export interface ScreenGeometry {
  readonly screenW: number;
  readonly screenH: number;
  readonly imageW: number;
  readonly imageH: number;
  /** Image-space point to screen-space. Out-of-range input throws `input_invalid`. */
  toScreen(p: Point): Point;
  /** Screen-space point to image-space. Out-of-range input throws `input_invalid`. */
  toImage(p: Point): Point;
  /** 0-999 normalized point (Gemini convention) to image-space. */
  fromNormalized(p: Point): Point;
  /** Image-space point to 0-999 normalized. */
  toNormalized(p: Point): Point;
}

const NORMALIZED_MAX = 999;

function assertInRange(name: string, v: number, max: number): void {
  if (!Number.isFinite(v) || v < 0 || v > max) {
    throw new DesktopError('input_invalid', `${name}=${v} is outside 0..${max}`);
  }
}

/** Scale `v` from 0..fromMax to 0..toMax so that both corners map exactly. */
function scale(v: number, fromMax: number, toMax: number): number {
  if (fromMax === 0) return 0;
  return Math.round((v * toMax) / fromMax);
}

/**
 * D2 of the desktop plan: tool coordinates live in image space. At the default
 * 1280x800 the image is the screen and every mapping is the identity. Corner
 * pixels map to corner pixels (scale uses size-1), and nothing is ever
 * clamped: callers get `input_invalid` instead (unit-tested in
 * src/__tests__/geometry.test.ts).
 */
export function createScreenGeometry(init: ScreenGeometryInit): ScreenGeometry {
  const { screenW, screenH, imageW, imageH } = init;
  for (const [n, v] of Object.entries(init)) {
    if (!Number.isInteger(v) || v < 1) {
      throw new DesktopError('input_invalid', `geometry ${n}=${v} must be a positive integer`);
    }
  }
  const sx = screenW - 1;
  const sy = screenH - 1;
  const ix = imageW - 1;
  const iy = imageH - 1;
  return {
    screenW,
    screenH,
    imageW,
    imageH,
    toScreen(p) {
      assertInRange('x', p.x, ix);
      assertInRange('y', p.y, iy);
      return { x: scale(p.x, ix, sx), y: scale(p.y, iy, sy) };
    },
    toImage(p) {
      assertInRange('x', p.x, sx);
      assertInRange('y', p.y, sy);
      return { x: scale(p.x, sx, ix), y: scale(p.y, sy, iy) };
    },
    fromNormalized(p) {
      assertInRange('x', p.x, NORMALIZED_MAX);
      assertInRange('y', p.y, NORMALIZED_MAX);
      return { x: scale(p.x, NORMALIZED_MAX, ix), y: scale(p.y, NORMALIZED_MAX, iy) };
    },
    toNormalized(p) {
      assertInRange('x', p.x, ix);
      assertInRange('y', p.y, iy);
      return { x: scale(p.x, ix, NORMALIZED_MAX), y: scale(p.y, iy, NORMALIZED_MAX) };
    },
  };
}
