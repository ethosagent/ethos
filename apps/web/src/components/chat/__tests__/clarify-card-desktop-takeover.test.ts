// Plan 08 Task 6.4 — the `desktop_takeover` variant of `ClarifyCard`.
//
// Asserted against the markup it ships (the `renderToStaticMarkup` precedent of
// clarify-card-takeover.test.ts): the panel is not a question box, it offers
// "Open desktop" and "Decline", and it must not render an answer form.

import type { ClarifyRequestEvent } from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ClarifyCard } from '../ClarifyCard';

const REQUEST: ClarifyRequestEvent = {
  type: 'clarify.request',
  requestId: 'req-desktop',
  question: 'Take over the desktop — sign in to the portal',
  kind: 'desktop_takeover',
  meta: { sessionId: 's1' },
  defaultDeadlineAt: new Date(Date.now() + 15 * 60_000).toISOString(),
};

describe('ClarifyCard — desktop_takeover', () => {
  const html = renderToStaticMarkup(
    createElement(ClarifyCard, { request: REQUEST, onOpenDesktop: () => undefined }),
  );

  it('names the pause and shows the reason verbatim', () => {
    expect(html).toContain('Agent paused — it needs you at the desktop');
    expect(html).toContain('Take over the desktop — sign in to the portal');
  });

  it('offers Open desktop and Decline, and no answer form', () => {
    expect(html).toContain('Open desktop');
    expect(html).toContain('Decline');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('<textarea');
  });

  it('is labelled as a desktop takeover region', () => {
    expect(html).toContain('aria-label="Desktop takeover"');
  });

  it('disables Open desktop when the host gave it no way to open one', () => {
    const bare = renderToStaticMarkup(createElement(ClarifyCard, { request: REQUEST }));
    expect(bare).toMatch(/<button[^>]*disabled[^>]*>\s*<span>Open desktop/);
  });
});
