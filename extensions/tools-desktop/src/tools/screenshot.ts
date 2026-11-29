import type { Tool } from '@ethosagent/types';
import { DESKTOP_DESCRIPTIONS } from '../descriptions';
import {
  asArgs,
  boolArg,
  DESKTOP_CAPABILITIES,
  type DesktopToolDeps,
  guarded,
  runAction,
} from './common';

/** `desktop_screenshot`: the first call of every task. No effect field: it changes nothing. */
export function createScreenshotTool(deps: DesktopToolDeps): Tool {
  return {
    name: 'desktop_screenshot',
    description: DESKTOP_DESCRIPTIONS.desktop_screenshot,
    toolset: 'desktop',
    maxResultChars: 8_000,
    outputIsUntrusted: true,
    capabilities: DESKTOP_CAPABILITIES,
    isAvailable: () => deps.availability?.().ok ?? true,
    schema: {
      type: 'object',
      properties: {
        ocr: { type: 'boolean', description: 'Include the screen text read by OCR. Default true.' },
      },
    },
    execute: guarded(deps, async (raw, ctx) => {
      const ocr = boolArg(asArgs(raw), 'ocr', true);
      return runAction(deps, ctx, {
        tool: 'desktop_screenshot',
        effect: 'none',
        screenshot: true,
        readOnly: true,
        ocr,
        settle: false,
        prepare: () => ({ recordArgs: { ocr }, act: async () => {} }),
      });
    }),
  };
}
