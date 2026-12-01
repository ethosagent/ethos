// I-28 — `browser_screenshot` hands the picture to the model as
// `ToolResult.images` (processTools, packages/core/src/agent-loop/stages/
// tool-processing.ts), not as base64 text inside `value`. Convention copied
// from extensions/tools-desktop/src/tools/common.ts.

import type { ToolContext } from '@ethosagent/types';
import type { BrowserContext, Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserScreenshotTool } from '../browser-screenshot';
import { type BrowserSession, makeMapKey, policyFingerprint, sessions } from '../sessions';

vi.mock('../sessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sessions')>()),
  isPlaywrightInstalled: () => true,
}));

function seed(sessionId: string, bytes: Buffer): void {
  const policy = {};
  const page = {
    url: () => 'https://example.com/',
    isClosed: () => false,
    screenshot: async () => bytes,
    viewportSize: () => ({ width: 1280, height: 720 }),
  } as unknown as Page;
  const session: BrowserSession = {
    context: { route: async () => {} } as unknown as BrowserContext,
    page,
    refs: new Map(),
    lastUrl: 'https://example.com/',
    policyFingerprint: policyFingerprint(policy),
    consoleLogs: [],
    tier: 'stock',
    pendingWarnings: [],
    lastActiveAt: Date.now(),
    close: async () => {},
  };
  sessions.set(makeMapKey(sessionId, policy), session);
}

function ctx(sessionId: string): ToolContext {
  return {
    sessionId,
    sessionKey: `cli:${sessionId}`,
    platform: 'cli',
    workingDir: '/tmp',
    currentTurn: 1,
    messageCount: 1,
    abortSignal: new AbortController().signal,
    emit: () => {},
    resultBudgetChars: 10_000,
    networkPolicy: {},
  };
}

afterEach(() => sessions.clear());

describe('browser_screenshot as an image', () => {
  it('returns the JPEG in images[0] and only {marker, dimensions, url} in value', async () => {
    const bytes = Buffer.from('jpeg-bytes');
    seed('s1', bytes);
    const r = await browserScreenshotTool.execute({}, ctx('s1'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.images).toHaveLength(1);
    expect(r.images?.[0]?.mediaType).toBe('image/jpeg');
    expect(r.images?.[0]?.data).toBe(bytes.toString('base64'));
    const parsed = JSON.parse(r.value);
    expect(parsed).toEqual({
      marker: '[screenshot: browser page]',
      dimensions: { width: 1280, height: 720 },
      url: 'https://example.com/',
    });
    expect(r.value).not.toContain(bytes.toString('base64'));
  });

  it('declares outputIsUntrusted (page pixels are page-authored)', () => {
    expect(browserScreenshotTool.outputIsUntrusted).toBe(true);
  });

  it('no longer refuses a screenshot over the old 70,000-char text cap', async () => {
    seed('s2', Buffer.alloc(120_000, 1));
    const r = await browserScreenshotTool.execute({}, ctx('s2'));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.images?.[0]?.data.length).toBeGreaterThan(70_000);
  });
});
