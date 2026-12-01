// ---------------------------------------------------------------------------
// browser_screenshot tool
// ---------------------------------------------------------------------------

import type { Tool, ToolResult } from '@ethosagent/types';
import {
  acquireAgentLease,
  findActiveSession,
  isPlaywrightInstalled,
  takeoverRefusalResult,
} from './sessions';

export const browserScreenshotTool: Tool = {
  name: 'browser_screenshot',
  description:
    'Take a screenshot of the current browser page. The picture is attached as an image the model can see; the text result holds the viewport dimensions and URL.',
  toolset: 'browser',
  outputIsUntrusted: true, // the pixels are page-authored; same stance as tools-desktop screenshot
  maxResultChars: 2_000, // text only; the JPEG travels in `images` (VISION_IMAGE_MAX_BYTES applies)
  capabilities: {
    network: { allowedHosts: ['*'] }, // browser navigates agent-supplied URLs
    process: { allowedBinaries: ['docker'] },
  },
  isAvailable: isPlaywrightInstalled,
  schema: { type: 'object', properties: {}, required: [] },
  async execute(_, ctx): Promise<ToolResult> {
    const session = findActiveSession(ctx.sessionId, ctx.networkPolicy ?? {});
    if (!session) {
      return {
        ok: false,
        error:
          'No active browser session under the current network policy. Call browse_url first (a personality / network policy switch tears down prior sessions).',
        code: 'execution_failed',
      };
    }
    // Shared lease for the WHOLE screenshot, not just up to the first await —
    // a takeover starting mid-capture waits for it rather than racing it.
    const release = acquireAgentLease(ctx.sessionId, session);
    if (!release) return takeoverRefusalResult();

    try {
      const screenshot = await session.page.screenshot({ type: 'jpeg', quality: 60 });
      const b64 = screenshot.toString('base64');
      const viewport = session.page.viewportSize() ?? { width: 1280, height: 720 };
      return {
        ok: true,
        value: JSON.stringify({
          marker: '[screenshot: browser page]', // stored-transcript stand-in for the image (ToolResult.images)
          dimensions: viewport,
          url: session.lastUrl,
        }),
        images: [{ mediaType: 'image/jpeg', data: b64, filename: 'browser-screenshot.jpg' }],
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: 'execution_failed',
      };
    } finally {
      release();
    }
  },
};
