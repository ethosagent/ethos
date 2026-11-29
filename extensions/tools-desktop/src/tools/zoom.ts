import type { Tool } from '@ethosagent/types';
import { DESKTOP_DESCRIPTIONS } from '../descriptions';
import { DesktopError } from '../errors';
import {
  asArgs,
  DESKTOP_CAPABILITIES,
  type DesktopToolDeps,
  guarded,
  intArg,
  runAction,
} from './common';

/**
 * `desktop_zoom`: crop of the current screen plus its OCR text. Read-only, so no `effect` field.
 * The crop keeps its native pixels: desktopd has no scale op, so a small crop is not enlarged.
 */
export function createZoomTool(deps: DesktopToolDeps): Tool {
  return {
    name: 'desktop_zoom',
    description: DESKTOP_DESCRIPTIONS.desktop_zoom,
    toolset: 'desktop',
    maxResultChars: 8_000,
    outputIsUntrusted: true,
    capabilities: DESKTOP_CAPABILITIES,
    isAvailable: () => deps.availability?.().ok ?? true,
    schema: {
      type: 'object',
      required: ['region'],
      properties: {
        region: {
          type: 'array',
          items: { type: 'integer', minimum: 0 },
          minItems: 4,
          maxItems: 4,
          description: 'Image-pixel rectangle [x0, y0, x1, y1]; x1 and y1 are exclusive.',
        },
      },
    },
    execute: guarded(deps, async (raw, ctx) => {
      const args = asArgs(raw);
      const r = args.region;
      if (!Array.isArray(r) || r.length !== 4) {
        throw new DesktopError('input_invalid', 'region must be [x0, y0, x1, y1]');
      }
      const box = asArgs({ x0: r[0], y0: r[1], x1: r[2], y1: r[3] });
      return runAction(deps, ctx, {
        tool: 'desktop_zoom',
        effect: 'none',
        screenshot: true,
        readOnly: true,
        settle: false,
        prepare: (ops) => {
          const { imageW, imageH } = ops.geometry;
          const x0 = intArg(box, 'x0', 0, imageW - 1);
          const y0 = intArg(box, 'y0', 0, imageH - 1);
          const x1 = intArg(box, 'x1', x0 + 1, imageW);
          const y1 = intArg(box, 'y1', y0 + 1, imageH);
          const a = ops.geometry.toScreen({ x: x0, y: y0 });
          const b = ops.geometry.toScreen({ x: x1 - 1, y: y1 - 1 });
          return {
            recordArgs: { region: r },
            act: async () => {},
            region: { x: a.x, y: a.y, w: b.x - a.x + 1, h: b.y - a.y + 1 },
          };
        },
      });
    }),
  };
}
